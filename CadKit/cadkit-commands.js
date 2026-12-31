// ===== CadKit 命令の統一入口（2026-12-15）===========================================
// SolidCraft の「全操作が {command, params}。画面もスクリプトもAIも同じ経路」を CadKit に取り込む。
//   CK_CMD.list(filter)       … 命令の一覧（id・要約・分類）
//   CK_CMD.describe(id)       … 入力の形・例・結果の形
//   CK_CMD.call(id, params)   … 1命令を実行（履歴に積む。取り消し・再生成・保存がそのまま効く）
//   CK_CMD.batch(cmds, opts)  … 複数をまとめて実行。1つでも失敗したら全部を巻き戻す（dryRun も可）
//   CK_CMD.guide()            … AI向けの使い方（読む順・落とし穴）
// 命令は既存の runOp / core* の上に被せる薄い層。新しい状態は持たない。
// 面・辺は「点で指す」（その点に最も近い面・辺を選ぶ）。内部の番号を知らなくてよい。
(function(){
'use strict';
const REG=new Map();   // id -> {id,summary,group,readonly,params,example,run}
function reg(def){REG.set(def.id,def);}
const num=(v,d)=>Number.isFinite(+v)?+v:d;
const need=(p,k)=>{if(p[k]===undefined||p[k]===null)throw new Error('「'+k+'」が要る');return p[k];};
const bodyOf=(sel)=>{ // 体の指定: 番号(0始まり) / 名前 / colorIdx 付きオブジェクト
  if(sel===undefined||sel===null){if(!bodies.length)throw new Error('体がまだ無い');return bodies[bodies.length-1];}
  if(typeof sel==='number'){const b=bodies[sel];if(!b)throw new Error('体['+sel+']が無い（0〜'+(bodies.length-1)+'）');return b;}
  const b=bodies.find(x=>x.name===sel)||bodies.find(x=>String(x.name).includes(String(sel)));
  if(!b)throw new Error('体「'+sel+'」が無い。いまの体: '+bodies.map(x=>x.name).join(', '));return b;};
const idxOf=b=>bodies.indexOf(b);
const vec=v=>{if(!Array.isArray(v)||v.length!==3||!v.every(Number.isFinite))throw new Error('[x,y,z] の3つの数で書く');return new THREE.Vector3(v[0],v[1],v[2]);};
const round=(x,n=3)=>Number.isFinite(x)?+x.toFixed(n):x;
const bboxOf=b=>{const bb=new THREE.Box3().setFromObject(b.mesh);return{min:bb.min.toArray().map(x=>round(x)),max:bb.max.toArray().map(x=>round(x)),size:bb.getSize(new THREE.Vector3()).toArray().map(x=>round(x))};};
function snapshot(){return{ops:ops.length,sketches:sketches.length,bodies:bodies.length,seq:typeof seq==='number'?seq:null,hist:historyPos};}
function bodySummary(b,i){
  const bb=bboxOf(b);
  return{index:i,name:b.name,bbox:bb,faces:b.occtFaces?b.occtFaces.length:null,edges:b.occtEdges?b.occtEdges.length:null,
    kernel:b.occtShape?'occt':'mesh',visible:b.mesh.visible};
}
function bodiesDelta(before){
  const now=bodies.map(b=>b.name);
  return{bodies:bodies.length,added:bodies.slice(before.bodies).map((b,k)=>bodySummary(b,before.bodies+k)),ops:ops.length-before.ops,sketches:sketches.length-before.sketches};
}
// ---- 点で指す --------------------------------------------------------------
// 点が遠すぎる指定は黙って別の面・辺を選ばず失敗させる（AI が座標を間違えた時に、別の場所を丸めない）
function pickTol(b,tol){if(Number.isFinite(+tol))return +tol;const bb=new THREE.Box3().setFromObject(b.mesh).getSize(new THREE.Vector3());return Math.max(2,Math.max(bb.x,bb.y,bb.z)*0.05);}
function pickFace(pt,bodySel,tol){
  const P=vec(pt),cand=bodySel!==undefined?[bodyOf(bodySel)]:bodies;let best=null;
  for(const b of cand){for(const f of (b.occtFaces||[])){
    if(!f.center)continue;
    const d=f.planar?Math.abs(P.clone().sub(f.center).dot(f.normal))+P.clone().sub(f.center).addScaledVector(f.normal,-P.clone().sub(f.center).dot(f.normal)).length()*0.01:P.distanceTo(f.center);
    if(!best||d<best.d)best={d,b,f};}}
  if(!best)throw new Error('面が見つからない（体がB-repでない？）');
  const lim=pickTol(best.b,tol);if(best.d>lim)throw new Error('点['+P.toArray().map(x=>round(x,2))+']の近くに面が無い（いちばん近い面まで '+round(best.d,1)+' mm、許容 '+round(lim,1)+' mm）。inspect.faces / inspect.pick で座標を確かめる');
  return best;
}
function pickEdge(pt,bodySel,tol){
  const P=vec(pt),cand=bodySel!==undefined?[bodyOf(bodySel)]:bodies;let best=null;
  for(const b of cand){for(const it of (b.occtEdges||[])){
    const c=it.chain;let d=Infinity;
    for(const seg of c.segPts){const a=seg[0],e=seg[1],ab=e.clone().sub(a),t=Math.max(0,Math.min(1,P.clone().sub(a).dot(ab)/(ab.lengthSq()||1)));d=Math.min(d,a.clone().addScaledVector(ab,t).distanceTo(P));}
    if(!best||d<best.d)best={d,b,it,c};}}
  if(!best)throw new Error('辺が見つからない');
  const lim=pickTol(best.b,tol);if(best.d>lim)throw new Error('点['+P.toArray().map(x=>round(x,2))+']の近くに辺が無い（いちばん近い辺まで '+round(best.d,1)+' mm、許容 '+round(lim,1)+' mm）。inspect.edges / inspect.pick で座標を確かめる');
  return best;
}
// ---- パラメトリック（段階2）: 式つきパラメータ・スケッチ図形の結び・掃引 ---------------------
// modelParameters[name] = {value, unit, expr?}。expr があれば value は式から再計算する（他のパラメータを参照できる）。
// sk.shapeRefs = [{shape: 図形の番号, key: 'w'|'h'|'r'|'cx'|'cy'|'x'|'y', expr: '数 or 式'}]
// どちらも保存形式の追加フィールド。古い .cadkit.json はそのまま読め、新しい版の値だけ式を持つ。
function recomputeParams(overrides){
  const raw={};
  for(const [k,v] of Object.entries(modelParameters))raw[k]=(overrides&&k in overrides)?overrides[k]:(typeof v.expr==='string'&&v.expr.trim()!==''?v.expr:v.value);
  if(overrides)for(const k of Object.keys(overrides))if(!(k in raw))raw[k]=overrides[k];
  return window.CK_SM.resolveParams(raw);
}
function applyParamValues(vals){
  for(const [k,v] of Object.entries(vals)){const p=modelParameters[k];if(p&&Number.isFinite(v))p.value=v;}
}
function applyShapeRefs(vals){
  let n=0;
  for(const sk of sketches){
    if(!Array.isArray(sk.shapeRefs)||!sk.shapeRefs.length)continue;
    for(const r of sk.shapeRefs){const sh=sk.shapes[r.shape];if(!sh)continue;
      const scope={};for(const k of Object.keys(vals))scope[k]=()=>vals[k];
      const v=typeof r.expr==='number'?r.expr:window.CK_SM.evalExpr(String(r.expr),scope);
      if(Number.isFinite(v)){sh[r.key]=v;n++;}}
    try{rebuildSketchLines(sk);}catch(_){}
  }
  return n;
}
// 全部を作り直す: 式→値→図形→履歴の順。失敗は例外で返す（呼び出し側で巻き戻す）
function regenerateParametric(overrides){
  const vals=recomputeParams(overrides);
  applyParamValues(vals);applyShapeRefs(vals);solveAllV2();
  replayOps();
  return vals;
}
function totalVolumeCm3(){const bom=window.__buildBOM({});return bom.total_volume_cm3;}
function modelFingerprint(){
  const bs=bodies.map(b=>{const bb=bboxOf(b);return{name:b.name,size:bb.size,faces:b.occtFaces?b.occtFaces.length:null};});
  return{bodies:bs,volume_cm3:totalVolumeCm3(),skipped:ops.filter(o=>o._skipped).length};
}
// ---- スケッチソルバー v2 の接続（段階3a/3b）-----------------------------------------------
// sk.solver==='v2' のスケッチだけ。拘束は sk.constraints（既存と同じ置き場）に {type, refs, value?, expr?} で持つ。
// expr（式）があれば、パラメータで数にして value に入れてから解く（段階2のパラメータと同じ名前が使える）。
function constraintScope(){
  const vals=recomputeParams();const scope={};for(const k of Object.keys(vals))scope[k]=()=>vals[k];return scope;
}
function resolveConstraintValues(sk){
  const scope=constraintScope();let n=0;
  for(const c of (sk.constraints||[])){
    if(typeof c.expr==='string'&&c.expr.trim()!==''){
      try{const v=window.CK_SM.evalExpr(c.expr,scope);if(Number.isFinite(v)){c.value=v;n++;}}catch(e){c._exprError=String(e.message||e);}
    }else if(typeof c.expr==='number'){c.value=c.expr;n++;}
  }
  return n;
}
function solveSketchV2(sk,opts){
  try{resolveConstraintValues(sk);}catch(_){}
  // 固定拘束で、位置が省略(value 無し)のものは、いまの位置を覚える（初回に固定した位置が動かない）
  for(const c of (sk.constraints||[])){if(c.type==='fix'&&!Array.isArray(c.value)){try{
    const m=window.CK_SOLVER.buildModel(sk),r=c.refs[0],sh=sk.shapes[r.sh];let at=null;
    if(sh.type==='poly')at=sh.pts[r.pt];else if(sh.type==='circle')at=[sh.cx,sh.cy];else if(sh.type==='rect'){const k=+r.pt;at=[[sh.x,sh.y],[sh.x+sh.w,sh.y],[sh.x+sh.w,sh.y+sh.h],[sh.x,sh.y+sh.h]][k];}
    if(at)c.value=[at[0],at[1]];}catch(_){}}}
  const r=window.CK_SOLVER.apply(sk,opts||{});
  sk._solve={status:r.status,dof:r.dof,dofFree:r.dofFree,rank:r.rank,rows:r.rows,residual:r.residual,conflicts:r.conflicts,redundant:r.redundant,bad:r.bad};
  return r;
}
function solveAllV2(){ // パラメータが変わった時に、v2 のスケッチを全部解き直す
  let n=0;for(const sk of sketches){if(sk.solver==='v2'&&(sk.constraints||[]).length){solveSketchV2(sk);try{rebuildSketchLines(sk);}catch(_){}n++;}}return n;
}
// ---- 検査（読むだけ） --------------------------------------------------------
reg({id:'inspect.bodies',group:'inspect',readonly:true,summary:'いまの体の一覧（名前・外接箱・面数・辺数）',params:{},example:{},
  run(){return{count:bodies.length,bodies:bodies.map((b,i)=>{const s=bodySummary(b,i);if(bodyColors[b.colorIdx])s.color=bodyColors[b.colorIdx];return s;})};}});
reg({id:'inspect.history',group:'inspect',readonly:true,summary:'履歴（操作の列）。どの操作が失敗でスキップされたかも分かる',params:{},example:{},
  run(){return{count:ops.length,activeCount:activeHistoryCount(),ops:ops.map((o,i)=>({i,type:o.type,label:o.label||o.op||'',skipped:!!o._skipped,suppressed:!!o.suppressed,group:o.group||null,groupLabel:o.groupLabel||null,dBodies:o._dBodies===undefined?null:o._dBodies,featureId:o.featureId,...(o._problem?{problem:{kind:o._problem.kind,reason:o._problem.reason,repairable:!!o._problem.repairable}}:{}),...(o.anchor?{anchor:{mode:o.anchor.mode,kind:o.anchor.kind,role:o.anchor.role,id:o.anchor.id,...(o.anchor.note?{note:o.anchor.note}:{})}}:{})}))};}});
reg({id:'inspect.sketches',group:'inspect',readonly:true,summary:'スケッチの一覧（面・図形の数）',params:{},example:{},
  run(){return{count:sketches.length,sketches:sketches.map(s=>({id:s.id,name:s.name,plane:s.plane,offset:s.offset,frame:s.frame||null,shapes:s.shapes.map(x=>x.type)}))};}});
reg({id:'inspect.measure',group:'inspect',readonly:true,summary:'体の寸法・体積。体積は既存の部品表と同じ計算（cm3）',
  params:{body:'体の番号か名前（省略=最後）'},example:{body:0},
  run(p){const b=bodyOf(p.body),i=idxOf(b);const bom=window.__buildBOM({});const row=bom.rows.find(r=>(r.members||[]).includes(b.id));
    return Object.assign(bodySummary(b,i),{volume_cm3:row?row.volume_cm3:null,bomName:row?row.name:null});}});
reg({id:'inspect.faces',group:'inspect',readonly:true,summary:'体の面の一覧（平面か・法線・中心）。穴や面を点で指す前に何があるか見る',
  params:{body:'体',limit:'最大件数(既定60)'},example:{body:0,limit:40},
  run(p){const b=bodyOf(p.body),lim=num(p.limit,60);const fs=(b.occtFaces||[]).map((f,i)=>({i,planar:!!f.planar,normal:f.normal?f.normal.toArray().map(x=>round(x,3)):null,center:f.center?f.center.toArray().map(x=>round(x,2)):null}));
    return{count:fs.length,faces:fs.slice(0,lim),truncated:fs.length>lim};}});
reg({id:'inspect.edges',group:'inspect',readonly:true,summary:'体の辺の一覧（直線/円・中心・半径）',
  params:{body:'体',limit:'最大件数(既定60)'},example:{body:0,limit:40},
  run(p){const b=bodyOf(p.body),lim=num(p.limit,60);const es=(b.occtEdges||[]).map((it,i)=>{const c=it.chain;return{i,kind:c.circle?'circle':c.line?'line':'curve',mid:c.mid.toArray().map(x=>round(x,2)),r:c.circle?round(c.r,3):undefined,center:c.circle?c.center.toArray().map(x=>round(x,2)):undefined};});
    return{count:es.length,edges:es.slice(0,lim),truncated:es.length>lim};}});
reg({id:'inspect.pick',group:'inspect',readonly:true,summary:'点に最も近い面と辺を返す（命令に渡す前に、狙いどおりか確かめる）',
  params:{point:'[x,y,z]',body:'体(省略=全部)'},example:{point:[0,0,12]},
  run(p){const out={};try{const f=pickFace(p.point,p.body,1e9);out.face={body:f.b.name,index:f.b.occtFaces.indexOf(f.f),planar:!!f.f.planar,normal:f.f.normal.toArray().map(x=>round(x,3)),distance:round(f.d,3)};}catch(e){out.face=null;}
    try{const e=pickEdge(p.point,p.body,1e9);out.edge={body:e.b.name,index:e.it.chain.occtIndex,kind:e.c.circle?'circle':e.c.line?'line':'curve',distance:round(e.d,3)};}catch(e){out.edge=null;}return out;}});
// ---- 検査命令（段階4）: 質量・重心・慣性 / 最小距離 / 干渉（数値）/ 穴の一覧 / 最小肉厚 ----------------
// どれも B-rep（OCCT）の厳密計算。画面のハイライトに頼らず、AI が数で読める形で返す。
const DENSITY={steel:7.85,'steel(鋼)':7.85,aluminum:2.70,alu:2.70,a5052:2.68,brass:8.5,copper:8.96,abs:1.04,pla:1.24,wood:0.6,plywood:0.6,mdf:0.75,acrylic:1.19,water:1.0};
function needBrep(b){if(!b.occtShape)throw new Error('体「'+b.name+'」は B-rep ではない（メッシュ）。project.new で kernel:occt にして作り直す');}
function massProps(b){
  needBrep(b);const g=new OCCT.GProp_GProps_1();
  try{OCCT.BRepGProp.VolumeProperties_1(b.occtShape,g,false,false,false);
    const c=g.CentreOfMass(),m=g.MatrixOfInertia();
    const r={volume:g.Mass(),com:[c.X(),c.Y(),c.Z()],I:[[1,1],[2,2],[3,3],[1,2],[1,3],[2,3]].map(([i,j])=>m.Value(i,j))};
    return r;
  }finally{g.delete();}
}
function minDistance(a,b){
  needBrep(a);needBrep(b);const d=new OCCT.BRepExtrema_DistShapeShape_1();
  try{d.LoadS1(a.occtShape);d.LoadS2(b.occtShape);if(!d.Perform(new OCCT.Message_ProgressRange_1()))throw new Error('最小距離を計算できなかった');
    const p1=d.PointOnShape1(1),p2=d.PointOnShape2(1);
    return{distance:d.Value(),on1:[p1.X(),p1.Y(),p1.Z()],on2:[p2.X(),p2.Y(),p2.Z()],solutions:d.NbSolution()};
  }finally{d.delete();}
}
function commonVolume(a,b){
  const r=occtBoolean(a.occtShape,b.occtShape,'common');
  try{if(!occtShapeHasFaces(r))return{volume:0,bbox:null};
    const g=new OCCT.GProp_GProps_1();OCCT.BRepGProp.VolumeProperties_1(r,g,false,false,false);const c=g.CentreOfMass();const v=g.Mass(),com=[c.X(),c.Y(),c.Z()];g.delete();
    return{volume:v,center:com};}
  finally{try{r.delete();}catch(_){}}
}
reg({id:'inspect.mass',group:'inspect',readonly:true,summary:'質量・重心・慣性（B-repの厳密計算）。material で密度を指定（steel/aluminum/a5052/abs/pla/wood…）か density(g/cm3)。質量は g。慣性は重心まわりでなく原点まわりの値（kg換算は呼び出し側）',
  params:{body:'体(省略=全部の合計)',material:'steel|aluminum|a5052|brass|copper|abs|pla|wood|mdf|acrylic',density:'g/cm3(material の代わり)'},example:{body:0,material:'a5052'},
  run(p){const d=Number.isFinite(+p.density)?+p.density:(p.material?DENSITY[String(p.material).toLowerCase()]:null);if(!d)throw new Error('material か density(g/cm3) が要る。使える material: '+Object.keys(DENSITY).join(', '));
    const list=p.body===undefined?bodies:[bodyOf(p.body)];if(!list.length)throw new Error('体が無い');
    let V=0,M=[0,0,0];const per=[];
    for(const b of list){const m=massProps(b);V+=m.volume;for(let i=0;i<3;i++)M[i]+=m.volume*m.com[i];per.push({name:b.name,volume_mm3:round(m.volume,2),mass_g:round(m.volume/1000*d,2),com:m.com.map(x=>round(x,3))});}
    const com=M.map(x=>round(x/V,3));
    return{density_g_cm3:d,volume_mm3:round(V,2),mass_g:round(V/1000*d,2),com,bodies:per,
      inertia_about_origin_mm5_per_density:list.length===1?massProps(list[0]).I.map(x=>round(x,2)):null};}});
reg({id:'inspect.clearance',group:'inspect',readonly:true,summary:'2つの体の最小距離と最近接点（隙間の検査）。距離0=接触か干渉。min を渡すと足りているかも返す',
  params:{a:'体',b:'体',min:'必要な最小隙間 mm(省略可)'},example:{a:0,b:1,min:2},
  run(p){const A=bodyOf(need(p,'a')),B=bodyOf(need(p,'b'));if(A===B)throw new Error('a と b は別の体');const r=minDistance(A,B);
    const out={a:A.name,b:B.name,distance_mm:round(r.distance,4),on_a:r.on1.map(x=>round(x,3)),on_b:r.on2.map(x=>round(x,3)),touching:r.distance<1e-6};
    if(p.min!==undefined){out.required_mm=+p.min;out.ok=r.distance>=+p.min-1e-9;out.margin_mm=round(r.distance-(+p.min),4);}return out;}});
reg({id:'inspect.interference',group:'inspect',readonly:true,summary:'全ペアの干渉を数で返す（交差体積 mm3 と重なりの中心）。画面のハイライトではなく AI が読める結果。count:0 なら干渉なし',
  params:{bodies:'[体,...](省略=全部)',min_volume:'これ未満は無視 mm3(既定 0.01)'},example:{},
  run(p){const list=(p.bodies?p.bodies.map(bodyOf):bodies).filter(b=>b.occtShape);const skipped=(p.bodies?p.bodies.map(bodyOf):bodies).filter(b=>!b.occtShape).map(b=>b.name);
    const minv=num(p.min_volume,0.01),hits=[],boxes=list.map(b=>new THREE.Box3().setFromObject(b.mesh));
    for(let i=0;i<list.length;i++)for(let j=i+1;j<list.length;j++){
      if(!boxes[i].intersectsBox(boxes[j]))continue;
      const c=commonVolume(list[i],list[j]);if(c.volume>minv)hits.push({a:list[i].name,b:list[j].name,volume_mm3:round(c.volume,3),center:c.center.map(x=>round(x,2))});}
    hits.sort((x,y)=>y.volume_mm3-x.volume_mm3);
    return{count:hits.length,checked:list.length,skipped_not_brep:skipped,interferences:hits.slice(0,50),truncated:hits.length>50};}});
reg({id:'inspect.holes',group:'inspect',readonly:true,summary:'穴の一覧（直径・中心・向き・深さ）。履歴の cut 押し出しの円/長方形から正確な寸法を読み、真円の円筒面（回転体・STEP取り込み）も拾う。CadKit は円を64角形にするので、B-repの面だけからは穴を数えられない',
  params:{body:'体(省略=最後)'},example:{body:0},
  run(p){const b=bodyOf(p.body);needBrep(b);const holes=[];
    // 1) 履歴: この体の cut 押し出し。円=丸穴、長方形=角穴。スケッチの面から中心と向きをワールドで出す
    for(const op of (b.sourceOps||[])){
      if(op.type!=='extrude'||op.mode!=='cut')continue;
      const sk=sketches.find(s=>s.id===op.sketchId);if(!sk)continue;const P=PLANES[sk.plane];if(!P)continue;
      const depth=Math.abs(+op.depth||0),dir=op.both?'both':op.invert?'invert':'normal';
      for(const sh of sk.shapes){
        if(sh.type!=='circle'&&sh.type!=='rect')continue;
        const uv=sh.type==='circle'?[sh.cx,sh.cy]:[sh.x+sh.w/2,sh.y+sh.h/2];
        const w=uvToWorld(sk.plane,sk.offset,uv[0],uv[1]);
        // 深さの向き: normal=+N 側 / invert=-N 側 / both=両側（中心を深さの中央にずらす）
        const N=P.N,off=dir==='normal'?depth/2:dir==='invert'?-depth/2:0,len=dir==='both'?depth:depth;
        const c=w.clone().addScaledVector(N,off);
        const row={kind:sh.type==='circle'?'丸穴':'角穴',center:c.toArray().map(x=>round(x,3)),axis:N.toArray().map(x=>round(x,3)),depth:round(len,3),label:op.label||'',sketch:sk.id};
        if(sh.type==='circle'){row.diameter=round(sh.r*2,3);}else{row.width=round(sh.w,3);row.height=round(sh.h,3);}
        holes.push(row);
      }
    }
    // 1b) 穴の命令（hole）: 引き算の op に付けた記録から。座ぐり・皿・ねじも読む
    for(const op of (b.sourceOps||[])){if(op.type!=='bodyop'||!op.hole)continue;const h=op.hole;
      const row={kind:h.thread?'ねじ穴':h.part==='cbore'?'座ぐり':h.part==='csink'?'皿穴':'丸穴',diameter:h.dia,center:h.p,axis:h.d,depth:h.depth!==null&&h.depth!==undefined?h.depth:(h.through?'貫通':null),through:!!h.through&&h.part==='main',label:h.label||'',command:'hole'};
      if(h.thread){row.thread=h.thread;row.tapDrill=h.tapDrill;}if(h.csAngle)row.csAngle=h.csAngle;holes.push(row);}
    // 2) 真円の円筒面（回転体の穴・丸め・STEP取り込み）
    const ex=new OCCT.TopExp_Explorer_2(b.occtShape,OCCT.TopAbs_ShapeEnum.TopAbs_FACE,OCCT.TopAbs_ShapeEnum.TopAbs_SHAPE);
    const seen=new Set(),cyl=[];
    try{while(ex.More()){
      const face=OCCT.TopoDS.Face_1(ex.Current()),ad=new OCCT.BRepAdaptor_Surface_2(face,true);
      try{if(ad.GetType().value===OCCT.GeomAbs_SurfaceType.GeomAbs_Cylinder.value&&face.Orientation_1()===OCCT.TopAbs_Orientation.TopAbs_REVERSED){
        const cy=ad.Cylinder(),loc=cy.Location(),ax=cy.Axis().Direction(),r=cy.Radius();
        const k=[round(r,3),round(loc.X(),1),round(loc.Y(),1),round(loc.Z(),1)].join('|');
        if(!seen.has(k)){seen.add(k);cyl.push({kind:'円筒面(真円)',diameter:round(2*r,3),center:[round(loc.X(),3),round(loc.Y(),3),round(loc.Z(),3)],axis:[round(ax.X(),3),round(ax.Y(),3),round(ax.Z(),3)],depth:round(Math.abs(ad.LastVParameter()-ad.FirstVParameter()),3)});}
        ax.delete();loc.delete();cy.delete();}}finally{ad.delete();}
      ex.Next();}}finally{ex.delete();}
    {const onAxis=(h,c)=>{const a=vec(c.axis).normalize(),q=vec(h.center).sub(vec(c.center));return q.addScaledVector(a,-q.dot(a)).length()<0.05;};
      for(const c of cyl)if(!holes.some(h=>h.command==='hole'&&Math.abs(h.diameter-c.diameter)<0.02&&onAxis(h,c)))holes.push(c);} // hole 命令で開けた穴は、円筒面と二重に数えない
    holes.sort((x,y)=>(x.diameter||x.width||0)-(y.diameter||y.width||0));
    return{count:holes.length,holes,note:'履歴の cut 押し出しから読むため、あとで別の操作（移動・回転）をした体は位置が操作前のまま。STEP取り込みの体は円筒面のみ'};}});
reg({id:'inspect.thickness',group:'inspect',readonly:true,summary:'板の最小肉厚の見積り。平面どうしの平行な向かい合う面の最短距離（平面の板・殻・板金向け）。指定した最小肉厚 min を下回る所があれば ok:false',
  params:{body:'体(省略=最後)',min:'必要な最小肉厚 mm(省略可)'},example:{body:0,min:1.5},
  run(p){const b=bodyOf(p.body);needBrep(b);const fs=(b.occtFaces||[]).filter(f=>f.planar&&f.normal&&f.center);let best=null;
    for(let i=0;i<fs.length;i++)for(let j=i+1;j<fs.length;j++){const a=fs[i],c=fs[j];if(a.normal.dot(c.normal)>-0.9999)continue;
      const d=Math.abs(c.center.clone().sub(a.center).dot(a.normal));if(d<1e-6)continue;
      // 面が重なって向かい合うか（法線方向に射影した中心が、互いの面の範囲に入るかは粗く、中心間の横ずれで判定）
      const lat=c.center.clone().sub(a.center).addScaledVector(a.normal,-c.center.clone().sub(a.center).dot(a.normal)).length();
      if(lat>Math.max(a.area||1e9,c.area||1e9)&&false)continue;
      if(!best||d<best.d)best={d,a,c,lat};}
    if(!best)throw new Error('向かい合う平行な平面が見つからない（曲面だけの体？）');
    const out={min_thickness_mm:round(best.d,4),between:[best.a.center.toArray().map(x=>round(x,2)),best.c.center.toArray().map(x=>round(x,2))],note:'平行な向かい合う平面の最短距離。曲面・斜めの壁は含まない見積り'};
    if(p.min!==undefined){out.required_mm=+p.min;out.ok=best.d>=+p.min-1e-9;}return out;}});
// ---- 拘束の命令（段階3f）-----------------------------------------------------------------
const CON_HELP={
 h:'辺を水平に',v:'辺を垂直に',para:'2辺を平行に',perp:'2辺を直角に',eq:'2辺（円弧は弧の長さ）を等長に',coin:'2点を一致',
 dist:'点-点の距離、または辺1本の長さ（value mm）',dx:'点Aから点Bへの水平距離（value）',dy:'点Aから点Bへの垂直距離（value）',
 angle:'辺1から辺2への角度（value 度。反時計回りが正）',radius:'円の半径（value）',diameter:'円の直径（value）',
 fix:'点を固定（value:[x,y] 省略=いまの位置）',conc:'同心（円どうし・円と点）',tan:'辺と円（円弧）が接する',arclen:'円弧の長さ（value mm。refs は円弧1つ {shape,circle:true}）',arcang:'円弧の角度（value 度。0より大きく360未満）',eqang:'2つの円弧の角度を等しく（refs は円弧2つ）',tane:'辺が円弧の端点で接する（refs: [辺, 円弧の端点 {shape,point:0|2}]。端点の一致 coin と組む）',onl:'点が辺の上',onc:'点が円周の上',mid:'点が辺の中点',eqr:'2つの円（円弧）を等半径に'};
const DIM_TYPES=new Set(['dist','dx','dy','angle','radius','diameter','arclen','arcang']);
function normRef(sk,r){
  if(!r||typeof r!=='object')throw new Error('参照は {shape,point|seg|circle} で書く（例 {shape:0,seg:1}）');
  const sh=r.shape!==undefined?r.shape:r.sh;if(!Number.isInteger(sh)||!sk.shapes[sh])throw new Error('図形['+sh+']が無い（0〜'+(sk.shapes.length-1)+'）');
  const out={sh};
  if(r.circle)out.circle=true;else if(r.seg!==undefined)out.seg=+r.seg;else if(r.point!==undefined)out.pt=r.point==='c'||r.point==='center'?'c':+r.point;else if(r.pt!==undefined)out.pt=r.pt==='c'?'c':+r.pt;
  else throw new Error('参照に point / seg / circle のどれかが要る');
  if(sk.shapes[sh].type==='arc'){ // 円弧: 点は 0=始点 1=中点 2=終点 'c'=中心。辺は無い
    if(out.seg!==undefined)throw new Error('円弧に辺は無い（点 point:0/1/2/"c"、または circle:true で指す）');
    if(out.pt!==undefined&&!(out.pt==='c'||out.pt===0||out.pt===1||out.pt===2))throw new Error('円弧の点は 0=始点 1=中点 2=終点 "c"=中心');}
  return out;
}
function skOf(p){const sk=p.sketch!==undefined?sketches.find(s=>s.id===p.sketch):sketches[sketches.length-1];if(!sk)throw new Error('スケッチが無い');return sk;}
function describeSolve(sk){const r=sk._solve||{};return{status:r.status||null,dof:r.dof??null,dofFree:r.dofFree??null,residual:r.residual??null,constraints:(sk.constraints||[]).length,conflicts:r.conflicts||[],redundant:r.redundant||[],bad:r.bad||[]};}
const STATUS_TEXT={ok:'自由度が残っている（まだ動く）',full:'完全に決まった（自由度0）',redundant:'冗長な拘束がある（矛盾はない）',conflict:'拘束が矛盾していて解けない'};
reg({id:'constraint.add',group:'constraint',summary:'スケッチに拘束を足して解く。寸法拘束は value（数）か expr（式 "W/2 - wall"）。足したあとの 状態・自由度(dof)・矛盾 を返す。矛盾する拘束は足さずに断る（dry は試すだけ）',
  params:{sketch:'スケッチid(省略=最後)',type:Object.keys(CON_HELP).join('|'),refs:'[{shape,point|seg|circle},...]  点: poly=頂点番号 / rect=角0〜3(左下,右下,右上,左上) / circle=point:"c"、arc=point:0始点/1中点/2終点/"c"中心（円弧は circle:true で円としても指せる）。辺: poly=辺番号 / rect=0〜3(下,右,上,左)',value:'数(寸法)',expr:'式(寸法)',force:'true で矛盾でも足す'},
  example:{type:'dist',refs:[{shape:0,seg:0}],value:40},
  run(p){const sk=skOf(p);const type=need(p,'type');if(!CON_HELP[type])throw new Error('拘束の type は '+Object.keys(CON_HELP).join('/'));
    const refs=(p.refs||[]).map(r=>normRef(sk,r));if(!refs.length)throw new Error('refs が要る');
    const c={type,refs};if(p.value!==undefined)c.value=p.value;if(p.expr!==undefined)c.expr=p.expr;
    if(type==='arclen'||type==='arcang'){if(refs.length!==1||sk.shapes[refs[0].sh].type!=='arc')throw new Error('「'+type+'」は円弧1つを指す（refs:[{shape:番号,circle:true}]）。図形['+refs[0].sh+']は円弧ではない');
      if(type==='arcang'&&c.value!==undefined&&!(+c.value>0&&+c.value<360))throw new Error('円弧の角度は 0 より大きく 360 未満（度）');
      if(type==='arclen'&&c.value!==undefined&&!(+c.value>0))throw new Error('円弧の長さは 0 より大きい（mm）');}
    if(DIM_TYPES.has(type)&&c.value===undefined&&c.expr===undefined)throw new Error('寸法拘束「'+type+'」には value か expr が要る');
    if(c.expr!==undefined&&typeof c.expr==='string'){try{resolveConstraintValues({constraints:[c]});}catch(e){throw new Error('式を読めない: '+e.message);}if(c._exprError)throw new Error('式を読めない: '+c._exprError);}
    const wasV2=sk.solver==='v2',before=JSON.parse(JSON.stringify({shapes:sk.shapes,constraints:sk.constraints||[]}));
    // 既存の（旧ソルバーの）拘束を持つスケッチを v2 に切り替える時は、旧い拘束をそのまま引き継ぐ
    sk.solver='v2';sk.constraints=sk.constraints||[];sk.constraints.push(c);
    const r=solveSketchV2(sk);
    if(r.status==='conflict'&&!p.force){ // 矛盾 → 元に戻して断る
      sk.constraints=before.constraints;sk.shapes=before.shapes;if(!wasV2)delete sk.solver;
      const why=(r.conflicts||[]).slice(0,4).map(x=>'拘束['+x.index+']'+x.type).join('、');
      throw new Error('この拘束を足すと矛盾して解けない（満たせない拘束: '+why+'）。constraint.list で確かめるか、force:true で足す');}
    rebuildSketchLines(sk);replayOps();
    return Object.assign({index:sk.constraints.length-1,statusText:STATUS_TEXT[r.status]},describeSolve(sk));}});
reg({id:'constraint.auto',group:'constraint',summary:'スケッチの自動拘束。手描きでわずかにずれた図形（線・矩形・円・円弧）から 一致(coin)・水平/垂直(hv)・同心(conc)・平行(para)・直角(perp)・等半径(eqr)・接線(tan)・等長(eq) を見つけ、矛盾・冗長なものを捨てて足す。円弧は端の一致・同心・等半径と、端で線に接する(tane)・弧の上で接する(tan)も見つける。さらに円弧の角度が決まった値（30・45・60・90・120・135・150・180・270度）に近ければその角度に(arcang)、2つの円弧の角度が同じなら等角(eqang)、円弧と線・円弧どうしの長さが同じなら等長(eq)にする（kinds の arc が角度、eq が長さ）。足したあとの自由度を返す。dry:true は足さずに候補だけ見る',
  params:{sketch:'スケッチid(省略=最後)',kinds:"配列。省略=全部。['coin','hv','conc','para','perp','eqr','tan','eq','arc']",angTol:'角度の許容(度, 既定2)',distTol:'点の一致の許容(mm, 既定0.5)',lenTol:'等長の許容(mm, 既定0.05)',radTol:'等半径の許容(mm, 既定0.05)',max:'試す候補の上限(既定300)',dry:'true で拘束を足さず、見つかったものだけ返す'},
  example:{dry:false},
  run(p){const sk=skOf(p);const o={};for(const k of ['kinds','angTol','distTol','lenTol','radTol','max','dry'])if(p[k]!==undefined)o[k]=p[k];
    const r=window.__ckAutoConstrain(sk,o);if(r.applied){rebuildSketchLines(sk);replayOps();}return Object.assign({sketch:sk.id},r);}});
reg({id:'constraint.remove',group:'constraint',summary:'拘束を番号で消す（constraint.list の index）。消したあと解き直す',params:{sketch:'',index:'拘束の番号'},example:{index:0},
  run(p){const sk=skOf(p);const i=num(p.index,-1);if(!sk.constraints||!sk.constraints[i])throw new Error('拘束['+p.index+']が無い（0〜'+((sk.constraints||[]).length-1)+'）');
    const gone=sk.constraints.splice(i,1)[0];if(sk.solver==='v2')solveSketchV2(sk);rebuildSketchLines(sk);replayOps();return Object.assign({removed:gone.type},describeSolve(sk));}});
reg({id:'constraint.list',group:'constraint',readonly:true,summary:'スケッチの拘束の一覧（種類・参照・値・式）と、解けているか・自由度・矛盾',params:{sketch:''},example:{},
  run(p){const sk=skOf(p);const cs=(sk.constraints||[]).map((c,i)=>({index:i,type:c.type,refs:c.refs,value:c.value??null,expr:c.expr??null,label:CON_HELP[c.type]||c.type}));
    return Object.assign({sketch:sk.id,solver:sk.solver||'legacy',list:cs},sk.solver==='v2'?describeSolve(sk):{status:null,note:'旧ソルバーのスケッチ。constraint.add を使うと v2 に切り替わる'});}});
reg({id:'constraint.solve',group:'constraint',summary:'いまの拘束を解き直して、図形を更新する。状態・自由度・矛盾・冗長を返す。パラメータを変えたあとにも使える',params:{sketch:''},example:{},
  run(p){const sk=skOf(p);if(sk.solver!=='v2')throw new Error('このスケッチは旧ソルバー。constraint.add で v2 に切り替わる');const r=solveSketchV2(sk);rebuildSketchLines(sk);replayOps();return Object.assign({statusText:STATUS_TEXT[r.status]},describeSolve(sk));}});
reg({id:'sketch.dof',group:'inspect',readonly:true,summary:'スケッチの自由度（あといくつ動けるか）と状態。dofFree=0 なら形は決まっている（位置と向きは固定拘束が要る）',params:{sketch:''},example:{},
  run(p){const sk=skOf(p);if(sk.solver!=='v2')return{sketch:sk.id,solver:'legacy',note:'旧ソルバー。自由度は数えない。constraint.add で v2 に'};const r=window.CK_SOLVER.solve(sk);
    return{sketch:sk.id,status:r.status,statusText:STATUS_TEXT[r.status],dof:r.dof,dofFree:r.dofFree,variables:r.vars,equations:r.rows,rank:r.rank,residual:r.residual,conflicts:r.conflicts,redundant:r.redundant};}});
// ---- 組み立て・関節・閉ループ・動作解析の命令（3c / 3d / 3e）-----------------------------------
// 体 → 成分(component) → 関節(joint) の木。閉ループ(loop)は木に入らない「ここで輪が閉じる」条件。
// p・d は設計（初期）姿勢のワールド座標。値は関節の value / value2 / value3（種類で意味が違う: joint.list の dofs を見る）。
const JOINT_HELP={fixed:'固定（動かない）',revolute:'回転（value=角度°）',prismatic:'直動（value=距離mm）',
 cylindrical:'円筒（value=回転°, value2=軸方向の距離mm）',screw:'ねじ（value=回転°。並進=pitch×°/360）',
 spherical:'球（value,value2,value3=3つの軸まわりの角度°。軸は d から決まる直交基底）',planar:'平面（value,value2=面内の2方向mm, value3=法線まわりの角度°）'};
const KIN=()=>window.CK_KIN;
function compOf(sel){
  if(sel===undefined||sel===null)throw new Error('成分を指定する');
  const c=components.find(x=>x.id===sel)||components.find(x=>x.name===sel)||(typeof sel==='number'?components[sel]:null);
  if(!c)throw new Error('成分「'+sel+'」が無い。いまの成分: '+components.map(x=>x.name).join(', '));return c;}
function jointOf(sel){const j=assemblyJoints.find(x=>x.id===sel)||assemblyJoints.find(x=>x.name===sel);if(!j)throw new Error('関節「'+sel+'」が無い。いまの関節: '+assemblyJoints.map(x=>x.name||x.id).join(', '));return j;}
function jointSummary(j){return{id:j.id,name:j.name,type:j.type,parent:componentById(j.parentId)?.name,child:componentById(j.childId)?.name,p:j.p.map(x=>round(x,3)),d:j.d.map(x=>round(x,3)),
  value:round(j.value),value2:j.value2!==undefined?round(j.value2):undefined,value3:j.value3!==undefined?round(j.value3):undefined,pitch:j.pitch,min:j.min,max:j.max,dofs:KIN().DOF[j.type]||0,help:JOINT_HELP[j.type]};}
function applyAssemblyToBodies(){try{evaluateJointLinks();applyPose();scene.updateMatrixWorld(true);}catch(e){}}
const v3=(a,dflt)=>{if(a===undefined)return dflt;if(!Array.isArray(a)||a.length!==3||!a.every(Number.isFinite))throw new Error('[x,y,z] の3つの数で書く');return a.slice();};
reg({id:'component.create',group:'assembly',summary:'体をまとめて成分(component)にする。bodies は体の番号か名前の配列。parent で親の成分を指定すると、親が動けば一緒に動く',
  params:{name:'成分の名前',bodies:'[体, ...]',parent:'親の成分(省略=根)'},example:{name:'クランク',bodies:[0]},
  run(p){const list=(p.bodies||[]).map(bodyOf);if(!list.length)throw new Error('bodies が要る');const idxs=list.map(b=>b.colorIdx);
    for(const c of components)c.idxs=c.idxs.filter(i=>!idxs.includes(i));
    const parent=p.parent!==undefined?compOf(p.parent):null;
    const c={id:stableId('component'),name:String(p.name||('Component '+(components.length+1))).slice(0,120),parentId:parent?parent.id:null,idxs,visible:true,locked:false,frame:null};
    components.push(c);return{id:c.id,name:c.name,bodies:list.map(b=>b.name),parent:parent?parent.name:null};}});
reg({id:'component.list',group:'assembly',readonly:true,summary:'成分の一覧（名前・親・体）',params:{},example:{},
  run(){return{count:components.length,components:components.map(c=>({id:c.id,name:c.name,parent:componentById(c.parentId)?.name||null,bodies:c.idxs.map(i=>bodies.find(b=>b.colorIdx===i)?.name).filter(Boolean)}))};}});
// ---- 色の塗り分け（第9波）: 色の命令・役割パレット・範囲塗り ------------------------------------------
// 状態は window.CK_PAINT.state。使った時だけ保存される（palettes / bodyRoles / activePalette / bodyPaint）。
// 色の本体は既存の bodyColors / bodyGlows / bodyMaterials（colorIdx キー）。履歴(ops)には積まない（makeTinRobot の paint と同じ）。
// 範囲塗りは体のメッシュを変えず、子メッシュ（オーバーレイ）を足す。ルールは「形」で決めるので、再計算のあとも塗り直される。
const PT={palettes:{},roles:{},active:null,rules:{},areas:{},toneRoles:{},glowRoles:{}}; // toneRoles: colorIdx→{a|b|c|d:役割}（tinRobotTone の塗り分け色。鞠の童の胴・腕・脚・頭・手など）
const PT_PRESETS={
  '宇宙服（クリーム×オレンジ）':{body:'#f3dcc0',accent:'#e35e31',crest:'#e35e31',sub:'#b9c0ca',visor:'#0b1220',eye:'#b8f0ff',glow:'#6ad8ff',rivGlow:'#a03e1c'},
  'ミント':{body:'#bfe5d8',accent:'#ff8a70',crest:'#ff8a70',sub:'#f3f6f2',visor:'#16212c',eye:'#fff0a0',glow:'#ffd54a',rivGlow:'#a04030'},
  '夜空':{body:'#3a5794',accent:'#f6c445',crest:'#f6c445',sub:'#8ea3c9',visor:'#0b1220',eye:'#b8f0ff',glow:'#6ad8ff',rivGlow:'#9a7a10'}};
// 鉄の童（makeTinRobot の初代 v1）と土蜘蛛（makeSpiderBot）の元の色と役割（第10波）。from_model {robot} で役割を付ける表。
//  鉄の童: body＝銀の板金・accent＝赤（差し色）・dark＝濃い灰（関節・顔の板）・cream＝クリーム・eye＝黄（目・灯）・blue＝青（腰・画面）・key＝ゼンマイの白銀・rivGlow＝リベットの光・antGlow＝アンテナの光
//  土蜘蛛: body＝黄の胴・limb＝生成りの脚・joint＝銀の玉関節・socket＝濃い灰の受け・wheel＝車輪・eye＝顔の球・accent＝橙の差し色・eyeLight＝目と口・glow＝目と口の光・antenna＝アンテナ球
const PT_ROBOTS={
  tin:{label:'鉄の童',presets:{
    'ブリキ（元の色）':{body:'#b9bec7',accent:'#c0392b',dark:'#454a54',cream:'#f2e8c9',eye:'#f7d13e',blue:'#23538f',key:'#e8ebf0',rivGlow:'#8a6a1e',antGlow:'#a03020'},
    '赤銅（あかがね）':{body:'#b87a4b',accent:'#2f5d7c',dark:'#3b2e28',cream:'#f0dcc0',eye:'#ffd36a',blue:'#7a2f22',key:'#e9d7b8',rivGlow:'#8a4a1e',antGlow:'#2f5d7c'},
    '若草ブリキ':{body:'#9cc39a',accent:'#e0703a',dark:'#3d4a40',cream:'#f4f0d6',eye:'#fff1a0',blue:'#2f6f5a',key:'#eef2e6',rivGlow:'#7a7a1e',antGlow:'#e0703a'}}},
  spider:{label:'土蜘蛛',presets:{
    '土蜘蛛（元の色）':{body:'#ebb446',limb:'#ece4d0',joint:'#c4cad1',socket:'#3a4049',wheel:'#24282d',eye:'#0b0e13',accent:'#e07a3a',eyeLight:'#b8f0ff',glow:'#7fe3ff',antenna:'#e35e31'},
    '夜警（紺×銀）':{body:'#2e4a7a',limb:'#d6dbe2',joint:'#9aa4b0',socket:'#1c222b',wheel:'#15181c',eye:'#05070a',accent:'#f2c14e',eyeLight:'#fff2b0',glow:'#ffd24a',antenna:'#f2c14e'},
    '森の蜘蛛（緑×生成り）':{body:'#6f9a4a',limb:'#efe7cf',joint:'#c9c2a8',socket:'#3a3f2e',wheel:'#23261d',eye:'#0b0e0a',accent:'#c8553a',eyeLight:'#d8ffb8',glow:'#9fff7a',antenna:'#c8553a'}}}};
for(const R of Object.values(PT_ROBOTS))for(const[n,p]of Object.entries(R.presets))PT_PRESETS[n]=p;
const PT_ALIAS={a:'宇宙服（クリーム×オレンジ）',b:'ミント',c:'夜空'};
const ptHex=(v,what)=>{
  if(typeof v==='string'&&/^#[0-9a-f]{6}$/i.test(v))return v.toLowerCase();
  if(typeof v==='string'&&/^#[0-9a-f]{3}$/i.test(v))return('#'+v[1]+v[1]+v[2]+v[2]+v[3]+v[3]).toLowerCase();
  if(typeof v==='string'&&/^[a-z]+$/i.test(v)){const c=new THREE.Color();try{c.setStyle(v);}catch(_){throw new Error((what||'色')+'「'+v+'」が読めない（#rrggbb で書く）');}return'#'+c.getHexString();}
  throw new Error((what||'色')+'は #rrggbb で書く（受け取った値: '+JSON.stringify(v)+'）');};
const ptEq=(a,b)=>String(a||'').toLowerCase()===String(b||'').toLowerCase();
const PT_TK={a:'tA',b:'tB',c:'tC',d:'tD'};
function ptToneState(){const o={};for(const b of bodies){const t=b.mesh.userData&&b.mesh.userData.tone;if(t&&t.opt&&b.mesh.material.userData.toneU){const s={};for(const k of ['a','b','c','d'])if(typeof t.opt[k]==='string')s[k]=t.opt[k];o[b.colorIdx]=s;}}return o;}
function ptSetTone(b,k,hex){const t=b.mesh.userData.tone,U=b.mesh.material.userData.toneU;if(!t||!U)return;t.opt[k]=hex;U[PT_TK[k]].value.set(hex);if(k==='b'&&t.opt.c===undefined)U.tC.value.set(hex);}
const ptIsTone=b=>!!(b.mesh.userData&&b.mesh.userData.tone&&b.mesh.material.userData.toneU);
function ptSetGlow(b,hex){const ci=b.colorIdx;bodyGlows[ci]=hex;if(bodyMaterials[ci])bodyMaterials[ci].emissive=hex;try{b.mesh.material.emissive.set(hex);}catch(_){}try{refreshBodyEmissive();}catch(_){}}
function ptSnap(){return JSON.stringify({gr:PT.glowRoles,c:bodyColors,g:bodyGlows,m:bodyMaterials,p:PT.palettes,r:PT.roles,a:PT.active,u:PT.rules,tr:PT.toneRoles,t:ptToneState()});}
const ptUndo=[],ptRedo=[]; // 色の変更の取り消し。at＝変更したときの履歴の有効な数（形の操作と混ざっても、画面の元に戻す・やり直すの順番どおりに戻すため）
const ptAt=()=>{try{return activeHistoryCount();}catch(_){return 0;}};
function ptPush(){ptUndo.push({at:ptAt(),s:ptSnap()});if(ptUndo.length>50)ptUndo.shift();ptRedo.length=0;}
function ptUndoStep(force){const e=ptUndo[ptUndo.length-1];if(!e||(!force&&e.at!==ptAt()))return false;ptUndo.pop();ptRedo.push({at:e.at,s:ptSnap()});ptRestore(e.s);try{window.__ckPaintUi&&window.__ckPaintUi.sync();}catch(_){}try{setStatus('色の変更を元に戻した');}catch(_){}return true;}
function ptRedoStep(){const e=ptRedo[ptRedo.length-1];if(!e||e.at!==ptAt())return false;ptRedo.pop();ptUndo.push({at:e.at,s:ptSnap()});ptRestore(e.s);try{window.__ckPaintUi&&window.__ckPaintUi.sync();}catch(_){}try{setStatus('色の変更をやり直した');}catch(_){}return true;}
function ptReplaceObj(dst,src){for(const k of Object.keys(dst))delete dst[k];Object.assign(dst,src);}
function ptRestore(s){const o=JSON.parse(s);ptReplaceObj(bodyColors,o.c);ptReplaceObj(bodyGlows,o.g);ptReplaceObj(bodyMaterials,o.m);ptReplaceObj(PT.palettes,o.p);ptReplaceObj(PT.roles,o.r);PT.active=o.a;ptReplaceObj(PT.rules,o.u);ptReplaceObj(PT.toneRoles,o.tr||{});ptReplaceObj(PT.glowRoles,o.gr||{});
  for(const b of bodies){const s=(o.t||{})[b.colorIdx];if(s&&ptIsTone(b))for(const k of Object.keys(s))ptSetTone(b,k,s[k]);}
  for(const b of bodies){const ci=b.colorIdx;if(bodyMaterials[ci])applyStoredBodyAppearance(b);else if(!ptIsTone(b)){const m=b.mesh.material;if(bodyColors[ci])m.color.set(bodyColors[ci]);else if(!m.vertexColors)m.color.copy((String(b.name).startsWith('地面')?groundMatBase:bodyMatBase).color);if(m.emissive)m.emissive.set(bodyGlows[ci]||'#000000');}}
  try{refreshBodyEmissive();}catch(_){}
  ptRefreshAll(true);}
function ptSetColor(b,hex){const ci=b.colorIdx;if(ptIsTone(b)){const o=b.mesh.userData.tone.opt;for(const k of ['a','b','c'])if(k==='a'||k==='b'||typeof o[k]==='string')ptSetTone(b,k,hex);return;}/* 塗り分けシェーダの部品は、色の本体が tone（mesh の色は白のまま） */bodyColors[ci]=hex;if(bodyMaterials[ci])bodyMaterials[ci].color=hex;if(!b.mesh.material.vertexColors)b.mesh.material.color.set(hex);}
function ptTargets(p,allowAll){
  const out=[];const add=b=>{if(b&&!out.includes(b))out.push(b);};
  if(Array.isArray(p.bodies))for(const s of p.bodies)add(bodyOf(s));
  if(p.body!==undefined&&p.body!==null)add(bodyOf(p.body));
  if(p.match!==undefined&&p.match!==null){let re;try{re=new RegExp(String(p.match));}catch(e){throw new Error('match が正規表現として読めない: '+e.message);}for(const b of bodies)if(re.test(String(b.name)))add(b);}
  if(p.component!==undefined&&p.component!==null){const c=compOf(p.component);for(const i of c.idxs)add(bodies.find(b=>b.colorIdx===i));}
  if(!out.length){if(allowAll&&p.all===true){bodies.forEach(add);}else throw new Error('対象の体が無い。body（番号/名前）・bodies（配列）・match（名前の正規表現）・component のどれかで指す');}
  return out;}
function ptPaletteOf(name,create){
  let n=String(name===undefined||name===null?'':name);if(PT_ALIAS[n])n=PT_ALIAS[n];
  if(PT.palettes[n])return{name:n,roles:PT.palettes[n]};
  const pk=Object.keys(PT_PRESETS).find(k=>k===n||k.startsWith(n)&&n.length>=2);
  if(pk){if(create!==false)PT.palettes[pk]={...PT_PRESETS[pk]};return{name:pk,roles:PT.palettes[pk]||PT_PRESETS[pk]};}
  throw new Error('パレット「'+n+'」が無い。いまのパレット: '+(Object.keys(PT.palettes).concat(Object.keys(PT_PRESETS)).join(', ')));}
function ptApplyPalette(name,only){
  const pal=PT.palettes[name];if(!pal)throw new Error('パレット「'+name+'」が無い');
  let applied=0;const missing=new Set();
  for(const b of (only||bodies)){const gr=PT.glowRoles[b.colorIdx];if(gr&&pal[gr]){ptSetGlow(b,pal[gr]);applied++;}
    const tr=PT.toneRoles[b.colorIdx];if(tr&&ptIsTone(b)){for(const[k,role]of Object.entries(tr)){const hx=pal[role];if(hx){ptSetTone(b,k,hx);applied++;}else missing.add(role);}continue;}
    const r=PT.roles[b.colorIdx];if(!r)continue;const hex=pal[r];if(!hex){missing.add(r);continue;}ptSetColor(b,hex);applied++;}
  if(PT.hasRules())ptRefreshAll(true);
  return{applied,missingRoles:[...missing]};}
// ---- 範囲塗り（オーバーレイ）----------------------------------------------------------------
PT.hasRules=()=>{for(const k in PT.rules)if(PT.rules[k]&&PT.rules[k].length)return true;return false;};
function ptClip(poly,hs){ // 凸の半空間の集まり（n·x - d >= 0 が内側）で多角形を切る
  for(const h of hs){if(!poly.length)break;const out=[];
    for(let i=0;i<poly.length;i++){const A=poly[i],B=poly[(i+1)%poly.length];
      const da=h[0]*A.x+h[1]*A.y+h[2]*A.z-h[3],db=h[0]*B.x+h[1]*B.y+h[2]*B.z-h[3];
      if(da>=0)out.push(A);
      if((da>=0)!==(db>=0)){const t=da/(da-db);out.push(new THREE.Vector3(A.x+(B.x-A.x)*t,A.y+(B.y-A.y)*t,A.z+(B.z-A.z)*t));}}
    poly=out;}
  return poly;}
function ptSketchProjection(r){
  const sk=sketchById(r.sketchId);
  if(!sk)return {multi:[]};
  const shapes=sketchShapes({...sk,shapes:sk.shapes.filter(s=>!s.construction&&shapeOutlineUV(s).loop)});
  if(!shapes.length)return {multi:[]};
  const plane=PLANES[sk.plane],origin=planeOrigin(sk.plane,sk.offset);
  const mesh=new THREE.ShapeGeometry(shapes);
  try{
   const p=mesh.getAttribute('position'),idx=mesh.getIndex(),regions=[];
   const N=plane.N.clone().normalize(),nf=r.side==='both'?null:{
    n:r.side==='back'?N.clone().negate():N,cos:1e-6
   };
   for(let i=0;i<(idx?idx.count:p.count);i+=3){
    const points=[0,1,2].map(j=>{
     const n=idx?idx.getX(i+j):i+j;
     return origin.clone().addScaledVector(plane.U,p.getX(n)).addScaledVector(plane.V,p.getY(n));
    });
    const [a,b,c]=points;
    if(b.clone().sub(a).cross(c.clone().sub(a)).dot(N)<0)points.reverse();
    const hs=points.map((point,j)=>{
     const inward=N.clone().cross(points[(j+1)%3].clone().sub(point)).normalize();
     return [...inward.toArray(),inward.dot(point)];
    });
    regions.push({hs,nf});
   }
   return {multi:regions};
  }finally{mesh.dispose();}
}
function ptOutlineRule(outline,color,id){
 const sk=outline&&sketchById(outline.sketch);
 if(!sk||!sk.shapes.some(s=>!s.construction&&shapeOutlineUV(s).loop))
  throw new Error('塗る範囲の閉じた輪郭があるスケッチを選択');
 return {id,kind:'outline',color,sketchId:sk.id,
  side:['front','back','both'].includes(outline.side)?outline.side:'front'};
}
function ptRegion(b,r,bb){ // ルール → {hs:[[nx,ny,nz,d]], nf:{n:Vector3,cos}|null}。形で決めるので、再計算のあとも同じ場所を指す
  const ax={x:0,y:1,z:2},frac=r.mode==='fraction',sz=bb.getSize(new THREE.Vector3()),mn=bb.min;
  const at=(a,v)=>frac?mn.getComponent(a)+v*sz.getComponent(a):v;
  if(r.kind==='outline')return ptSketchProjection(r);
  if(r.kind==='band'){const a=ax[r.axis],e=[0,0,0];e[a]=1;const lo=at(a,r.from),hi=at(a,r.to);return{hs:[[e[0],e[1],e[2],lo],[-e[0],-e[1],-e[2],-hi]],nf:null};}
  if(r.kind==='plane'){const n=new THREE.Vector3(...r.normal).normalize(),d=n.dot(new THREE.Vector3(...r.point));
    if(r.side==='both')return{hs:[],nf:null};
    return{hs:[r.side==='below'?[-n.x,-n.y,-n.z,-d]:[n.x,n.y,n.z,d]],nf:null};}
  if(r.kind==='box'){const lo=r.min.map((v,i)=>at(i,v)),hi=r.max.map((v,i)=>at(i,v));return{hs:[[1,0,0,lo[0]],[-1,0,0,-hi[0]],[0,1,0,lo[1]],[0,-1,0,-hi[1]],[0,0,1,lo[2]],[0,0,-1,-hi[2]]],nf:null};}
  if(r.kind==='faces'){const list=[];
    for(const pt of r.faces){let best=null;for(const f of (b.occtFaces||[])){if(!f.center||!f.planar)continue;const P=new THREE.Vector3(...pt),dn=Math.abs(P.clone().sub(f.center).dot(f.normal)),inpl=P.clone().sub(f.center).addScaledVector(f.normal,-P.clone().sub(f.center).dot(f.normal)).length();const d=dn*50+inpl*0.01;if(!best||d<best.d)best={d,f,dn};}
      if(best&&best.dn<0.5){const n=best.f.normal.clone().normalize(),d=n.dot(best.f.center);list.push({hs:[[n.x,n.y,n.z,d-0.05],[-n.x,-n.y,-n.z,-(d+0.05)]],nf:{n,cos:0.99}});}}
    return{multi:list};}
  if(r.kind==='src'){ // プラモデル化で1つにまとめた部品: 元の体（隠してある）の表面に乗る三角形だけを、元の体の色で塗る（胸のメーター・リベットなど）
    const sb=bodies.find(x=>x.colorIdx===r.src);if(!sb||!sb.mesh||!sb.mesh.geometry)return{multi:[]};
    const sg=sb.mesh.geometry,sp=sg.getAttribute('position');if(!sp)return{multi:[]};const si=sg.getIndex(),sn=si?si.count/3:sp.count/3,s=+r.s>0?+r.s:1,tol=+r.tol>0?+r.tol:0.12;
    const ST=[],lo=new THREE.Vector3(Infinity,Infinity,Infinity),hi=new THREE.Vector3(-Infinity,-Infinity,-Infinity);
    for(let t=0;t<sn;t++){const v=[0,1,2].map(k=>new THREE.Vector3().fromBufferAttribute(sp,si?si.getX(t*3+k):t*3+k).multiplyScalar(s));ST.push(new THREE.Triangle(v[0],v[1],v[2]));for(const q of v){lo.min(q);hi.max(q);}}
    lo.addScalar(-tol);hi.addScalar(tol);const cp=new THREE.Vector3(),c=new THREE.Vector3();
    return{hs:[],nf:null,test:(t)=>{c.copy(t.p[0]).add(t.p[1]).add(t.p[2]).multiplyScalar(1/3);if(c.x<lo.x||c.y<lo.y||c.z<lo.z||c.x>hi.x||c.y>hi.y||c.z>hi.z)return false;
      for(const T of ST){T.closestPointToPoint(c,cp);if(cp.distanceToSquared(c)<=tol*tol)return true;}return false;}};}
  throw new Error('ルールの種類が分からない: '+r.kind);}
function ptClearOverlay(b){for(const o of b.mesh.children.filter(x=>x.userData&&x.userData.paintOverlay)){b.mesh.remove(o);o.geometry&&o.geometry.dispose();o.material&&o.material.dispose();}}
function ptColorOf(c){if(typeof c==='string'&&c[0]==='@'){const role=c.slice(1),pal=PT.active&&PT.palettes[PT.active];if(pal&&pal[role])return pal[role];return'#888888';}return c;}
function ptBuild(b,preview){
  ptClearOverlay(b);
  const saved=PT.rules[b.colorIdx]||[],rules=preview?[...saved,preview]:saved;
  if(!preview)delete PT.areas[b.colorIdx];
  if(!rules.length)return;
  const g=b.mesh.geometry,pos=g.getAttribute('position');if(!pos)return;if(!g.boundingBox)g.computeBoundingBox();
  const idx=g.getIndex(),nT=idx?idx.count/3:pos.count/3,V=i=>new THREE.Vector3().fromBufferAttribute(pos,idx?idx.getX(i):i);
  const tri=[];for(let t=0;t<nT;t++){const A=V(t*3),B=V(t*3+1),C=V(t*3+2),n=new THREE.Vector3().crossVectors(B.clone().sub(A),C.clone().sub(A));const l=n.length();if(l<1e-12)continue;tri.push({p:[A,B,C],n:n.multiplyScalar(1/l)});}
  const BK=new Map(),areas={}; // 光る色（glow）ごとに重ね塗りのメッシュを分ける（kind:'src' のリベット・目など）
  rules.forEach((r,k)=>{const reg=ptRegion(b,r,g.boundingBox),regs=reg.multi||[reg],col=new THREE.Color(ptColorOf(r.color)),eps=0.03*(k+1);let area=0;
    const gk=typeof r.glow==='string'&&/^#[0-9a-f]{6}$/i.test(r.glow)?r.glow.toLowerCase():'';if(!BK.has(gk))BK.set(gk,{P:[],C:[]});const P=BK.get(gk).P,Cc=BK.get(gk).C;
    for(const t of tri){for(const R of regs){if(R.nf&&t.n.dot(R.nf.n)<R.nf.cos)continue;if(R.test&&!R.test(t))continue;
      const poly=ptClip(t.p.slice(),R.hs);if(poly.length<3)continue;
      for(let i=1;i+1<poly.length;i++){const a=poly[0],c1=poly[i],c2=poly[i+1];area+=new THREE.Vector3().crossVectors(c1.clone().sub(a),c2.clone().sub(a)).length()/2;
        for(const q of[a,c1,c2]){P.push(q.x+t.n.x*eps,q.y+t.n.y*eps,q.z+t.n.z*eps);Cc.push(col.r,col.g,col.b);}}
      }}
    areas[r.id]=area;});
  if(!preview)PT.areas[b.colorIdx]=areas;
  ptPaintMeshes(b,BK);
  if(preview)return areas[preview.id]||0;
}
function ptPaintMeshes(b,BK){
  for(const[gk,{P,C:Cc}]of BK){if(!P.length)continue;
  const og=new THREE.BufferGeometry();og.setAttribute('position',new THREE.Float32BufferAttribute(P,3));og.setAttribute('color',new THREE.Float32BufferAttribute(Cc,3));og.computeVertexNormals();
  const bm=b.mesh.material,om=new THREE.MeshStandardMaterial({vertexColors:true,side:THREE.DoubleSide,metalness:bm.metalness??.15,roughness:bm.roughness??.65,transparent:!!bm.transparent,opacity:bm.opacity??1,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2,...(gk?{emissive:new THREE.Color(gk)}:{})});
  const m=new THREE.Mesh(og,om);m.name='塗り分け';m.userData.paintOverlay=true;m.renderOrder=2;b.mesh.add(m);}}
function ptRefreshAll(force){if(!force&&!PT.hasRules())return;for(const b of bodies){if(PT.rules[b.colorIdx]&&PT.rules[b.colorIdx].length||b.mesh.children.some(x=>x.userData&&x.userData.paintOverlay))ptBuild(b);}}
function ptRuleOut(ci,r){const a=(PT.areas[ci]||{})[r.id];return{...r,area_mm2:a===undefined?null:+a.toFixed(3)};}
const ptRuleSeq=()=>'paint-'+(1+Object.values(PT.rules).reduce((n,l)=>n+l.length,0)+Math.floor(Math.random()*1000));
window.CK_PAINT={state:PT,
  previewOutline:(b,outline,color)=>ptBuild(b,ptOutlineRule(outline,color,'outline-preview')),
  clearPreview:b=>ptBuild(b),refreshAll:(f)=>{ptRefreshAll(f);try{window.CK_KIT&&window.CK_KIT.reapply();}catch(_){}} /*CK-KIT: 作った部品の名前・隠す状態も付け直す*/,active:()=>PT.hasRules(),
  save(){const o={};if(Object.keys(PT.palettes).length)o.palettes=JSON.parse(JSON.stringify(PT.palettes));if(Object.keys(PT.roles).length)o.bodyRoles={...PT.roles};if(PT.active)o.activePalette=PT.active;if(Object.keys(PT.glowRoles).length)o.glowRoles={...PT.glowRoles};try{const K=window.CK_KIT&&window.CK_KIT.state;if(K&&K.parts.length)o.kitParts={parts:K.parts.map(x=>({...x})),hidden:K.hidden.slice()};if(K.scale&&K.scale!==1)o.kitParts.scale=K.scale;}catch(_){} /*CK-KIT 使った時だけ*/if(Object.keys(PT.toneRoles).length)o.toneRoles=JSON.parse(JSON.stringify(PT.toneRoles));
    const rl={};for(const k in PT.rules)if(PT.rules[k]&&PT.rules[k].length)rl[k]=JSON.parse(JSON.stringify(PT.rules[k]));if(Object.keys(rl).length)o.bodyPaint=rl;return o;},
  load(d){try{const JU=(d&&Array.isArray(d.assemblyJoints)?d.assemblyJoints:[]).filter(x=>x&&x.type==='spherical'&&Array.isArray(x.u)&&x.u.length===3&&x.u.every(Number.isFinite)&&Math.hypot(...x.u)>1e-9);if(JU.length){const put=()=>{let n=0;for(const x of JU){const j=assemblyJoints.find(y=>y.id===x.id);if(j&&j.type==='spherical'){j.u=x.u.map(Number);n++;}}if(n)try{applyAssemblyToBodies();}catch(_){}};put();setTimeout(put,0);}}catch(_){} /* 球関節の第1軸 u（プラモデル化の手足）を読み直す */
    try{window.CK_KIT&&window.CK_KIT.reset();const k=d&&d.kitParts;if(k&&Array.isArray(k.parts)&&window.CK_KIT){if(+k.scale>0&&+k.scale!==1)window.CK_KIT.state.scale=+k.scale;window.CK_KIT.state.parts=k.parts.filter(x=>x&&Number.isFinite(+x.colorIdx)).map(x=>({label:String(x.label||'部品'),colorIdx:+x.colorIdx,compId:x.compId||null,src:String(x.src||'')}));window.CK_KIT.state.hidden=(k.hidden||[]).map(Number).filter(Number.isFinite);setTimeout(()=>{try{window.CK_KIT.reapply();}catch(_){}},0);}}catch(_){}ptReplaceObj(PT.glowRoles,{});ptReplaceObj(PT.toneRoles,{});ptReplaceObj(PT.palettes,{});ptReplaceObj(PT.roles,{});PT.active=null;ptReplaceObj(PT.rules,{});ptReplaceObj(PT.areas,{});ptUndo.length=0;ptRedo.length=0;
    if(!d)return;const hx=v=>typeof v==='string'&&/^#[0-9a-f]{6}$/i.test(v);
    if(d.palettes&&typeof d.palettes==='object')for(const[n,p]of Object.entries(d.palettes)){const q={};for(const[r,h]of Object.entries(p||{}))if(hx(h))q[String(r).slice(0,40)]=h.toLowerCase();PT.palettes[String(n).slice(0,80)]=q;}
    if(d.bodyRoles&&typeof d.bodyRoles==='object')for(const[k,v]of Object.entries(d.bodyRoles))if(typeof v==='string')PT.roles[k]=v.slice(0,40);
    if(typeof d.activePalette==='string'&&PT.palettes[d.activePalette])PT.active=d.activePalette;
    if(d.glowRoles&&typeof d.glowRoles==='object')for(const[k,v]of Object.entries(d.glowRoles))if(typeof v==='string')PT.glowRoles[k]=v.slice(0,40);
    if(d.toneRoles&&typeof d.toneRoles==='object')for(const[k,v]of Object.entries(d.toneRoles))if(v&&typeof v==='object'){const m={};for(const[kk,rr]of Object.entries(v))if(PT_TK[kk]&&typeof rr==='string')m[kk]=rr.slice(0,40);PT.toneRoles[k]=m;}
    if(d.bodyPaint&&typeof d.bodyPaint==='object')for(const[k,l]of Object.entries(d.bodyPaint))if(Array.isArray(l))PT.rules[k]=l.filter(r=>r&&typeof r.id==='string'&&['band','plane','box','faces','outline'].includes(r.kind)).slice(0,200).map(r=>JSON.parse(JSON.stringify(r)));
    ptRefreshAll(true);},
  reset(){try{window.CK_KIT&&window.CK_KIT.reset();}catch(_){}ptReplaceObj(PT.glowRoles,{});ptReplaceObj(PT.toneRoles,{});ptReplaceObj(PT.palettes,{});ptReplaceObj(PT.roles,{});PT.active=null;ptReplaceObj(PT.rules,{});ptReplaceObj(PT.areas,{});ptUndo.length=0;ptRedo.length=0;},
  setColor:ptSetColor,robots:PT_ROBOTS,makeSpider:(o)=>makeSpiderBot(o||{}),undoStep:()=>ptUndoStep(false),redoStep:()=>ptRedoStep(),canUndo:()=>{const e=ptUndo[ptUndo.length-1];return!!e&&e.at===ptAt();},canRedo:()=>{const e=ptRedo[ptRedo.length-1];return!!e&&e.at===ptAt();},undoDepth:()=>[ptUndo.length,ptRedo.length],toneState:ptToneState,pushUndo:ptPush,presets:PT_PRESETS,body:i=>bodies[i],projectPt:(p)=>{const v=new THREE.Vector3(p[0],p[1],p[2]).project(camera),r=renderer.domElement.getBoundingClientRect();return[r.left+(v.x+1)/2*r.width,r.top+(1-v.y)/2*r.height];},camPos:()=>camera.position.toArray(),canvas:()=>renderer.domElement,THREE:THREE,select:(l)=>{selBodies=l.slice();selBody=selBodies[0]||null;},fit:()=>fitView(),project:(i)=>{const b=bodies[i],bb=new THREE.Box3().setFromObject(b.mesh),v=bb.getCenter(new THREE.Vector3());v.y=bb.max.y;v.project(camera);const r=renderer.domElement.getBoundingClientRect();return[r.left+(v.x+1)/2*r.width,r.top+(1-v.y)/2*r.height];},bodyCount:()=>bodies.length,colors:()=>bodyColors,glows:()=>bodyGlows,makeRobot:(o)=>makeTinRobot(o)}; // makeRobot: 検査用（鞠の童を作る）
reg({id:'body.color',group:'appearance',summary:'体の色・発光・不透明度・金属感・粗さを設定する。体は body（番号/名前）・bodies（配列）・match（名前の正規表現）・component で指す。履歴には積まず、色の表（bodyColors）を直接変える（再計算・保存でも保たれる）',
  params:{body:'体（番号/名前）',bodies:'[体, ...]',match:'名前の正規表現（例 "^腕"）',component:'成分',color:'#rrggbb',emissive:'#rrggbb（発光色）',opacity:'0〜1',metalness:'0〜1',roughness:'0〜1'},
  example:{match:'^腕',color:'#e35e31'},
  run(p){const list=ptTargets(p);const col=p.color!==undefined?ptHex(p.color,'color'):null,em=p.emissive!==undefined?ptHex(p.emissive,'emissive'):null;
    const nm={opacity:p.opacity,metalness:p.metalness,roughness:p.roughness};for(const k of Object.keys(nm))if(nm[k]!==undefined&&!(Number.isFinite(+nm[k])&&+nm[k]>=0&&+nm[k]<=1))throw new Error(k+' は 0〜1 の数');
    if(col===null&&em===null&&Object.values(nm).every(v=>v===undefined))throw new Error('color・emissive・opacity・metalness・roughness のどれかが要る');
    ptPush();
    for(const b of list){const ci=b.colorIdx;const needMat=em!==null||Object.values(nm).some(v=>v!==undefined)||bodyMaterials[ci];
      if(needMat){const prev=bodyMaterials[ci]||{};const m=normalizeBodyMaterial({...prev,color:col||prev.color||bodyColors[ci],emissive:em||prev.emissive||bodyGlows[ci],opacity:nm.opacity!==undefined?+nm.opacity:prev.opacity,transparent:(nm.opacity!==undefined?+nm.opacity:prev.opacity??1)<1,metalness:nm.metalness!==undefined?+nm.metalness:prev.metalness,roughness:nm.roughness!==undefined?+nm.roughness:prev.roughness},ci);
        bodyMaterials[ci]=m;bodyColors[ci]=m.color;if(em!==null)bodyGlows[ci]=m.emissive;applyStoredBodyAppearance(b);}
      else ptSetColor(b,col);}
    ptRefreshAll();
    return{count:list.length,bodies:list.map(b=>b.name),color:col,emissive:em};}});
reg({id:'body.appearance',group:'appearance',readonly:true,summary:'体ごとの色・発光・不透明度・金属感・粗さ・役割・塗り分けルールの有無を読む。body/bodies/match/component で絞れる（省略=全部）',
  params:{body:'体',bodies:'[体]',match:'正規表現',component:'成分'},example:{},
  run(p){const list=(p.body!==undefined||p.bodies||p.match!==undefined||p.component!==undefined)?ptTargets(p):bodies;
    return{count:list.length,bodies:list.map(b=>{const ci=b.colorIdx,m=bodyMaterials[ci],mm=b.mesh.material;return{index:idxOf(b),name:b.name,color:bodyColors[ci]||null,meshColor:mm&&mm.color?'#'+mm.color.getHexString():null,emissive:bodyGlows[ci]||null,
      opacity:m?m.opacity:(mm&&mm.opacity!==undefined?mm.opacity:1),metalness:m?m.metalness:(mm&&mm.metalness!==undefined?mm.metalness:null),roughness:m?m.roughness:(mm&&mm.roughness!==undefined?mm.roughness:null),role:PT.roles[ci]||null,paintRules:(PT.rules[ci]||[]).length,...(ptIsTone(b)?{tone:ptToneState()[ci]}:{}),...(mm&&mm.vertexColors?{vertexColors:true}:{})};})};}});
reg({id:'palette.define',group:'appearance',summary:'役割パレットを作る/直す（名前→{役割:#hex}）。roles は {役割:色}。既にあれば役割を足す・直す（replace:true で置き換え）。使っているパレットなら、役割を持つ体がすぐ塗り直る',
  params:{name:'パレット名',roles:'{役割:#rrggbb}',replace:'true=役割を置き換え',undo:'false=取り消しの履歴に積まない（画面の色ドラッグ用）',apply:'true=すぐ塗る（既定: 使用中のパレットなら塗る）'},example:{name:'春',roles:{body:'#f3dcc0',accent:'#e35e31'}},
  run(p){const name=String(need(p,'name')).slice(0,80);const roles=need(p,'roles');if(typeof roles!=='object'||Array.isArray(roles))throw new Error('roles は {役割:色} で書く');
    const q={};for(const[r,h]of Object.entries(roles))q[String(r).slice(0,40)]=ptHex(h,'役割「'+r+'」の色');
    if(p.undo!==false)ptPush();const pal=(p.replace||!PT.palettes[name])?q:{...PT.palettes[name],...q};PT.palettes[name]=pal;
    let res=null;if(p.apply===true||(p.apply!==false&&PT.active===name)){PT.active=name;res=ptApplyPalette(name);}
    return{name,roles:{...pal},active:PT.active,...(res?{applied:res.applied}:{})};}});
reg({id:'palette.assign',group:'appearance',summary:'体に役割を付ける（role）。role が空なら外す。体は body/bodies/match/component で指す。パレットが決まっていれば、その役割の色にすぐ塗る',
  params:{body:'体',bodies:'[体]',match:'正規表現',component:'成分',role:'役割名（空=外す）',palette:'このパレットも使うことにする（名前）',apply:'false=塗らず役割だけ付ける'},example:{match:'^胴',role:'body'},
  run(p){const list=ptTargets(p);const role=p.role===undefined||p.role===null||p.role===''?null:String(p.role).slice(0,40);ptPush();
    if(p.palette!==undefined){const pl=ptPaletteOf(p.palette);PT.active=pl.name;}
    for(const b of list){if(role)PT.roles[b.colorIdx]=role;else delete PT.roles[b.colorIdx];}
    let painted=0,missing=false;if(role&&p.apply!==false&&PT.active){const hex=PT.palettes[PT.active][role];if(hex){for(const b of list){ptSetColor(b,hex);painted++;}ptRefreshAll();}else missing=true;}
    return{count:list.length,role,palette:PT.active,painted,...(missing?{note:'アクティブなパレット「'+PT.active+'」に役割「'+role+'」の色が無い（palette.define で足す）'}:{})};}});
reg({id:'palette.apply',group:'appearance',summary:'パレットで塗り直す。役割を持つ体だけ変わり、役割の無い体は変わらない。プリセット（宇宙服（クリーム×オレンジ）／ミント／夜空、別名 a/b/c）も名前で使える',
  params:{palette:'パレット名',bodies:'[体]（省略=全部）'},example:{palette:'ミント'},
  run(p){const pl=ptPaletteOf(need(p,'palette'));ptPush();PT.active=pl.name;const only=(p.bodies||p.body!==undefined||p.match!==undefined||p.component!==undefined)?ptTargets(p):null;const r=ptApplyPalette(pl.name,only);return{palette:pl.name,applied:r.applied,missingRoles:r.missingRoles,total:bodies.length,withRole:bodies.filter(b=>PT.roles[b.colorIdx]).length};}});
reg({id:'palette.list',group:'appearance',readonly:true,summary:'パレットの一覧（プロジェクトのパレット・プリセット・使用中・役割ごとの体の数）',params:{},example:{},
  run(){const cnt={};for(const b of bodies){const r=PT.roles[b.colorIdx];if(r)cnt[r]=(cnt[r]||0)+1;}return{active:PT.active,palettes:JSON.parse(JSON.stringify(PT.palettes)),presets:Object.keys(PT_PRESETS),roleCounts:cnt};}});
reg({id:'palette.remove',group:'appearance',summary:'パレットを消す（体の色と役割はそのまま）',params:{name:'パレット名'},example:{name:'春'},
  run(p){const n=String(need(p,'name'));if(!PT.palettes[n])throw new Error('パレット「'+n+'」が無い');ptPush();delete PT.palettes[n];if(PT.active===n)PT.active=null;return{removed:n,active:PT.active};}});
reg({id:'palette.from_model',group:'appearance',summary:'いまの色からパレットを作り、体に役割を付ける（今の塗り分けをパレットにする）。reference={役割:#hex} があれば、その色と同じ体にその役割を付ける（鞠の童の PALS.a など）。names:true なら体の名前から役割名を推測',
  params:{name:'パレット名（既定 いまの色）',reference:'{役割:#hex}（任意）',names:'true=体の名前から役割名を推測',rules:'true=塗り分けルール（帯・面）の色も役割にする（画面の「今の色からパレットを作る」はこれ）',robot:'tin（鉄の童）|spider（土蜘蛛）: そのロボの元の色と役割の表で役割を付ける（パレット名は元の色のプリセット名）',bodies:'[体]',match:'正規表現',apply:'true=パレットを使用中にする（既定 true）'},example:{name:'いまの色',names:true},
  run(p){if(p.robot!==undefined){const R=PT_ROBOTS[p.robot];if(!R)throw new Error('robot は '+Object.keys(PT_ROBOTS).join('|')+'（鉄の童=tin・土蜘蛛=spider）');const first=Object.keys(R.presets)[0];p={...p,reference:{...R.presets[first]},name:p.name||first};}
    const list=(p.body!==undefined||p.bodies||p.match!==undefined||p.component!==undefined)?ptTargets(p):bodies.slice();const name=String(p.name||'いまの色').slice(0,80);ptPush();
    const pal={};const rolesMade={};
    if(p.reference&&typeof p.reference==='object'){const ref=Object.entries(p.reference).map(([r,h])=>[r,ptHex(h)]);for(const[r,h]of ref)pal[r]=h;
      for(const b of list){const c=bodyColors[b.colorIdx];if(!c||ptIsTone(b))continue;const hit=ref.find(([r,h])=>ptEq(h,c));if(hit){PT.roles[b.colorIdx]=hit[0];rolesMade[hit[0]]=(rolesMade[hit[0]]||0)+1;}}}
    else{const groups=new Map();for(const b of list){const c=bodyColors[b.colorIdx];if(!c||ptIsTone(b))continue;const k=String(c).toLowerCase();if(!groups.has(k))groups.set(k,[]);groups.get(k).push(b);}
      const ordered=[...groups.entries()].sort((a,b)=>b[1].length-a[1].length);const used=new Set();let n=1;
      for(const[hex,bs]of ordered){let role=null;
        if(p.names){const pre=bs.map(b=>String(b.name).replace(/[\s\d\-_]+$/,'').replace(/^.*?[\s]/,m=>m));let common=pre[0]||'';for(const s of pre){let i=0;while(i<common.length&&i<s.length&&common[i]===s[i])i++;common=common.slice(0,i);}
          common=common.replace(/[\s\-_・]+$/,'');if(common.length>=2&&!used.has(common))role=common;}
        if(!role){while(used.has('role'+n))n++;role='role'+n;}
        used.add(role);pal[role]=hex;for(const b of bs)PT.roles[b.colorIdx]=role;rolesMade[role]=bs.length;}}
    { // 発光色（bodyGlows）: reference の役割と同じ色なら、その役割に結ぶ（reference なしなら新しい役割 glowN）
      const look=new Map();for(const[r,h]of Object.entries(pal)){const k=h.toLowerCase();if(!look.has(k))look.set(k,r);}let gn=1;
      for(const b of list){const g=bodyGlows[b.colorIdx];if(typeof g!=='string'||!/^#[0-9a-f]{6}$/i.test(g)||g==='#000000')continue;const hx=g.toLowerCase();let r=look.get(hx);
        if(!r&&!(p.reference&&typeof p.reference==='object')){while(pal['glow'+gn])gn++;r='glow'+gn;pal[r]=hx;look.set(hx,r);}
        if(r)PT.glowRoles[b.colorIdx]=r;else delete PT.glowRoles[b.colorIdx];}}
    { // 塗り分けシェーダ（tinRobotTone）の部品: 使っている色(a/b/c/d)を、同じ色の役割に結ぶ。無ければ（reference なしのとき）新しい役割にする
      const look=new Map();for(const[r,h]of Object.entries(pal)){const k=h.toLowerCase();if(!look.has(k))look.set(k,r);}let tn=1,toneN=0;
      for(const b of list){if(!ptIsTone(b))continue;const o=b.mesh.userData.tone.opt,m={};
        for(const k of ['a','b','c','d']){if(typeof o[k]!=='string')continue;const hx=ptHex(o[k]);let r=look.get(hx);
          if(!r&&!(p.reference&&typeof p.reference==='object')){while(pal['tone'+tn])tn++;r='tone'+tn;pal[r]=hx;look.set(hx,r);}
          if(r){m[k]=r;rolesMade[r]=(rolesMade[r]||0);}}
        if(Object.keys(m).length){PT.toneRoles[b.colorIdx]=m;toneN++;}else delete PT.toneRoles[b.colorIdx];}
      rolesMade.__tone=toneN;}
    if(p.rules===true){ // 塗り分けルール（帯・面など）の色も役割にする（色見本を変えると帯の色も一緒に変わる。第10波）
      const look=new Map();for(const[r,h]of Object.entries(pal)){const k=h.toLowerCase();if(!look.has(k))look.set(k,r);}let rn=1;
      for(const b of list){for(const r of (PT.rules[b.colorIdx]||[])){if(typeof r.color!=='string'||r.color[0]==='@')continue;const hx=r.color.toLowerCase();let role=look.get(hx);
        if(!role){while(pal['塗り分け'+rn])rn++;role='塗り分け'+rn;pal[role]=hx;look.set(hx,role);}r.color='@'+role;rolesMade[role]=rolesMade[role]||0;}}}
    PT.palettes[name]=pal;if(p.apply!==false)PT.active=name;if(p.rules===true)ptRefreshAll(true);
    const toneBodies=rolesMade.__tone||0;delete rolesMade.__tone;return{name,roles:Object.keys(pal).length,palette:{...pal},assigned:Object.values(rolesMade).reduce((a,b)=>a+b,0),toneBodies,roleCounts:rolesMade};}});
reg({id:'palette.variant',group:'appearance',summary:'パレットから別のパレットを作る。hue=色相を回す（度）、lightness=明るさを足す（-1〜1）、saturation=鮮やかさを足す、invert:true=明るさを反転',
  params:{from:'元のパレット',name:'新しい名前',hue:'度',lightness:'-1〜1',saturation:'-1〜1',invert:'true=明るさ反転',apply:'true=すぐ塗る'},example:{from:'ミント',name:'ミント+60',hue:60},
  run(p){const src=ptPaletteOf(need(p,'from'));const name=String(p.name||(src.name+'・変化')).slice(0,80);const roles={};const h=num(p.hue,0),dl=num(p.lightness,0),ds=num(p.saturation,0);
    for(const[r,hex]of Object.entries(src.roles)){const c=new THREE.Color(hex),hsl={};c.getHSL(hsl);hsl.h=((hsl.h*360+h)%360+360)%360/360;hsl.l=Math.min(1,Math.max(0,p.invert?1-hsl.l+dl:hsl.l+dl));hsl.s=Math.min(1,Math.max(0,hsl.s+ds));c.setHSL(hsl.h,hsl.s,hsl.l);roles[r]='#'+c.getHexString();}
    ptPush();PT.palettes[name]=roles;if(p.apply===true){PT.active=name;ptApplyPalette(name);}return{name,roles};}});
reg({id:'paint.region',group:'appearance',summary:'体の一部だけを塗るルール（形で決めるので、寸法を変えて再計算しても塗り直される）。領域は band（帯＝ストライプ）・plane（平面から上/下）・box（箱）・faces（面の上の点）・outline（スケッチ輪郭の投影）のどれか1つ。三角形は領域の境界で切って、境界ぴったりに塗る',
  params:{body:'体',bodies:'[体]',match:'正規表現',component:'成分',color:'#rrggbb か @役割名（使用中のパレットの役割色）',band:'{axis:"x"|"y"|"z",from,to,mode:"mm"|"fraction"}',plane:'{point:[x,y,z],normal:[x,y,z],side:"above"|"below"|"both"}',box:'{min:[x,y,z],max:[x,y,z],mode}',faces:'[[x,y,z],...] 面の上の点（平面の面）',outline:'{sketch:スケッチID,side:"front"|"back"|"both"}',id:'ルールの名前（同じ名前は置き換え）'},
  example:{body:0,color:'#e35e31',band:{axis:'x',from:20,to:40}},
  run(p){const list=ptTargets(p);const col=need(p,'color');const color=(typeof col==='string'&&col[0]==='@')?col:ptHex(col,'color');
    const kinds=['band','plane','box','faces','outline'].filter(k=>p[k]!==undefined);if(kinds.length!==1)throw new Error('領域は band・plane・box・faces・outline のどれか1つだけ書く');
    const kind=kinds[0],id=String(p.id||ptRuleSeq()).slice(0,60);
    const rule=kind==='outline'?ptOutlineRule(p.outline,color,id):{id,kind,color};
    if(kind==='band'){const B=p.band;if(!B||!['x','y','z'].includes(B.axis)||!Number.isFinite(+B.from)||!Number.isFinite(+B.to)||+B.to<=+B.from)throw new Error('band は {axis:"x"|"y"|"z", from, to}（to>from）');rule.axis=B.axis;rule.from=+B.from;rule.to=+B.to;if(B.mode==='fraction')rule.mode='fraction';}
    else if(kind==='plane'){const P=p.plane;if(!P||!Array.isArray(P.point)||!Array.isArray(P.normal))throw new Error('plane は {point:[x,y,z],normal:[x,y,z],side}');vec(P.point);vec(P.normal);rule.point=P.point.map(Number);rule.normal=P.normal.map(Number);rule.side=['above','below','both'].includes(P.side)?P.side:'above';}
    else if(kind==='box'){const B=p.box;if(!B)throw new Error('box は {min,max}');vec(B.min);vec(B.max);rule.min=B.min.map(Number);rule.max=B.max.map(Number);if(B.mode==='fraction')rule.mode='fraction';}
    else if(kind==='faces'){if(!Array.isArray(p.faces)||!p.faces.length)throw new Error('faces は [[x,y,z],...]');p.faces.forEach(vec);rule.faces=p.faces.map(q=>q.map(Number));}
    ptPush();
    for(const b of list){const l=PT.rules[b.colorIdx]||(PT.rules[b.colorIdx]=[]);const i=l.findIndex(r=>r.id===rule.id);const r2=JSON.parse(JSON.stringify(rule));if(i>=0)l[i]=r2;else l.push(r2);ptBuild(b);}
    return{id:rule.id,kind,bodies:list.map(b=>b.name),areas:list.map(b=>ptRuleOut(b.colorIdx,rule).area_mm2)};}});
reg({id:'paint.clear',group:'appearance',summary:'塗り分けルールを消す（id を書けばそのルールだけ。全部の体なら all:true）。下地の色に戻る',
  params:{body:'体',bodies:'[体]',match:'正規表現',component:'成分',all:'true=全部の体',id:'ルールの名前（省略=全部のルール）'},example:{body:0},
  run(p){const list=ptTargets(p,true);ptPush();let n=0;for(const b of list){const l=PT.rules[b.colorIdx];if(!l)continue;const keep=p.id?l.filter(r=>r.id!==p.id):[];n+=l.length-keep.length;if(keep.length)PT.rules[b.colorIdx]=keep;else delete PT.rules[b.colorIdx];ptBuild(b);}
    return{removed:n};}});
reg({id:'paint.list',group:'appearance',readonly:true,summary:'塗り分けルールの一覧（体ごと。塗った面積 mm2 つき）',params:{body:'体（省略=全部）'},example:{},
  run(p){const list=(p.body!==undefined||p.bodies||p.match!==undefined||p.component!==undefined)?ptTargets(p):bodies;const out=[];for(const b of list){for(const r of (PT.rules[b.colorIdx]||[]))out.push({body:b.name,index:idxOf(b),...ptRuleOut(b.colorIdx,r)});}return{count:out.length,rules:out};}});
reg({id:'paint.undo',group:'appearance',summary:'色・役割・パレット・塗り分けルールの直前の変更を取り消す（履歴(ops)とは別の取り消し）',params:{},example:{},
  run(){if(!ptUndoStep(true))throw new Error('これ以上戻れない');return{remaining:ptUndo.length};}});
reg({id:'joint.add',group:'assembly',summary:'関節を足す。type: '+Object.keys(JOINT_HELP).join('|')+'。parent の成分に対して child の成分が動く。p=回転中心、d=軸（設計姿勢のワールド座標）。木に閉路ができる、子が2つの親を持つ指定は断る（閉ループは loop.add）',
  params:{name:'名前',type:Object.keys(JOINT_HELP).join('|'),parent:'親の成分',child:'子の成分',p:'[x,y,z] 回転中心/基準点',d:'[x,y,z] 軸（既定 [0,1,0]）',min:'第1自由度の下限',max:'第1自由度の上限',value:'初期値',pitch:'ねじのピッチ mm/回転'},
  example:{name:'肘',type:'revolute',parent:'腕',child:'前腕',p:[0,0,0],d:[0,0,1],min:-120,max:0},
  run(p){const type=need(p,'type');if(!ASSEMBLY_TYPES.has(type))throw new Error('type は '+[...ASSEMBLY_TYPES].join('/'));
    const par=compOf(p.parent),ch=compOf(p.child);if(par===ch)throw new Error('親と子は別の成分');
    if(assemblyJoints.some(j=>j.childId===ch.id))throw new Error('「'+ch.name+'」には既に親の関節がある（木では子は1つの親だけ）。輪を閉じたいときは loop.add');
    if(componentWouldCycle(ch.id,par.id))throw new Error('この関節だと成分の木が輪になる。輪を閉じたいときは loop.add');
    const d=v3(p.d,[0,1,0]);if(Math.hypot(...d)<1e-9)throw new Error('d（軸）は 0 でない向き');
    const rev=type==='prismatic'||type==='planar'?[-100,100]:[-180,180];
    let min=num(p.min,rev[0]),max=num(p.max,rev[1]);if(min>max)[min,max]=[max,min];
    const j={id:stableId('joint'),name:String(p.name||('Joint '+(assemblyJoints.length+1))).slice(0,120),parentId:par.id,childId:ch.id,type,p:v3(p.p,[0,0,0]),d:new THREE.Vector3().fromArray(d).normalize().toArray(),min,max,value:0};
    if(['cylindrical','screw','spherical','planar'].includes(type)){j.value2=0;j.value3=0;if(type==='screw')j.pitch=num(p.pitch,1);}
    j.value=clampAssemblyJoint(j,num(p.value,0));
    assemblyJoints.push(j);ch.parentId=par.id;applyAssemblyToBodies();return jointSummary(j);}});
reg({id:'joint.set',group:'assembly',summary:'関節の値を変えて体を動かす。value / value2 / value3（種類による）。範囲(min/max)を超える値は範囲に収まる',
  params:{joint:'関節の id か名前',value:'',value2:'',value3:''},example:{joint:'肘',value:-45},
  run(p){const j=jointOf(need(p,'joint'));if(p.value!==undefined)j.value=clampAssemblyJoint(j,num(p.value,j.value));
    if(p.value2!==undefined){if(j.value2===undefined)throw new Error('この種類('+j.type+')に value2 は無い');j.value2=num(p.value2,j.value2);}
    if(p.value3!==undefined){if(j.value3===undefined)throw new Error('この種類('+j.type+')に value3 は無い');j.value3=num(p.value3,j.value3);}
    applyAssemblyToBodies();return jointSummary(j);}});
reg({id:'joint.list',group:'assembly',readonly:true,summary:'関節の一覧（種類・値・範囲・自由度）',params:{},example:{},
  run(){return{count:assemblyJoints.length,joints:assemblyJoints.map(jointSummary)};}});
reg({id:'joint.remove',group:'assembly',summary:'関節を消す（その関節を使う連動・閉ループの条件も消える）',params:{joint:''},example:{joint:'肘'},
  run(p){const j=jointOf(need(p,'joint'));assemblyJoints=assemblyJoints.filter(x=>x!==j);jointLinks=jointLinks.filter(l=>l.sourceId!==j.id&&l.targetId!==j.id);applyAssemblyToBodies();return{removed:j.name};}});
reg({id:'loop.add',group:'assembly',summary:'閉ループの条件を足す（リンク機構の「ここで輪が閉じる」）。kind: pin=2つの成分の点を一致＋軸を平行（ピン結合）/ point=点の一致のみ / dist=2点の距離を value に保つ（棒）。a・b は {comp, p:[x,y,z], d?}（設計姿勢のワールド座標で、その成分に付いた点）',
  params:{id:'名前',kind:'pin|point|dist',a:'{comp,p,d?}',b:'{comp,p,d?}',value:'dist の距離'},example:{id:'B',kind:'pin',a:{comp:'カプラ',p:[10,5,0],d:[0,0,1]},b:{comp:'ロッカー',p:[10,5,0],d:[0,0,1]}},
  run(p){const kind=need(p,'kind');if(!['pin','point','dist'].includes(kind))throw new Error('kind は pin/point/dist');
    const end=(e,label)=>{if(!e||typeof e!=='object')throw new Error(label+' は {comp,p,d?}');const c=compOf(e.comp);const o={comp:c.id,p:v3(e.p,null)};if(!o.p)throw new Error(label+'.p が要る');if(e.d)o.d=v3(e.d);return o;};
    const L={id:String(p.id||('loop-'+(assemblyLoops.length+1))),kind,a:end(p.a,'a'),b:end(p.b,'b')};if(kind==='dist')L.value=num(p.value,NaN);if(kind==='dist'&&!(L.value>=0))throw new Error('dist には value（距離mm）が要る');
    if(assemblyLoops.some(x=>x.id===L.id))throw new Error('同じ id の閉ループがある: '+L.id);assemblyLoops.push(L);return{id:L.id,kind,count:assemblyLoops.length};}});
reg({id:'loop.list',group:'assembly',readonly:true,summary:'閉ループの条件の一覧',params:{},example:{},run(){return{count:assemblyLoops.length,loops:assemblyLoops.map(L=>({id:L.id,kind:L.kind,a:{comp:componentById(L.a.comp)?.name,p:L.a.p},b:{comp:componentById(L.b.comp)?.name,p:L.b.p},value:L.value}))};}});
reg({id:'loop.remove',group:'assembly',summary:'閉ループの条件を消す',params:{id:''},example:{id:'B'},run(p){const i=assemblyLoops.findIndex(x=>x.id===p.id);if(i<0)throw new Error('閉ループ「'+p.id+'」が無い');assemblyLoops.splice(i,1);return{removed:p.id};}});
function kinInputs(){ // 本体の成分・関節を、核が読む形（行優先の4x4に使う素の配列）にする
  return{comps:components.map(c=>({id:c.id,parentId:c.parentId})),joints:assemblyJoints.map(j=>Object.assign({},j,{p:j.p.slice(),d:j.d.slice()}))};
}
function drivenKeys(driven){ // {関節名: 値} → {関節id: 値}（'名前:1' = 第2自由度）
  const out={};for(const[k,v]of Object.entries(driven||{})){const[name,slot]=String(k).split(':');const j=jointOf(name);out[slot?j.id+':'+slot:j.id]=num(v,NaN);if(!Number.isFinite(out[slot?j.id+':'+slot:j.id]))throw new Error('駆動の値は数: '+k);}return out;}
function kinLinks(p){ // 関節リンク（線形・歯車・ラック・カム）を核が読む形で。p.links===false なら無視
  // 既存のプロジェクトの挙動を変えない: 歯車・ラック・カム（kind つき）が1つも無ければ、これまでどおりリンクは無視する。p.links===true なら線形も含めて従う
  if(p&&p.links===false)return null;const all=jointLinks.filter(l=>l.enabled!==false);
  if(!(p&&p.links===true)&&!all.some(l=>l.kind&&l.kind!=='linear'))return null;
  return all.map(l=>Object.assign({},l));
}
reg({id:'assembly.solve',group:'assembly',summary:'駆動する関節の値を決めて、閉ループを解く。残りの関節の値を求めて体を動かす（apply:false で動かさず試すだけ）。自由度(mobility)・残差・解けたかを返す。現在の姿勢が初期値なので、近い組み方の解に収束する',
  params:{driven:'{関節名: 値}  例 {"クランク":30}。第2自由度は "名前:1"',apply:'true(既定)=体を動かす',links:'false で 歯車・ラック・カムなどの関節リンクを無視（既定=歯車・ラック・カムがあるときだけリンクに従う。true で線形リンクにも従う）'},example:{driven:{'クランク':30}},
  run(p){const{comps,joints}=kinInputs();if(!assemblyLoops.length)throw new Error('閉ループが無い。loop.add で足す（木だけの組み立ては joint.set で動かせる）');
    const r=KIN().solveLoops(comps,joints,assemblyLoops,drivenKeys(p.driven),{links:kinLinks(p)});
    const out={ok:r.ok,residual:r.residual,iterations:r.iterations,unknowns:r.unknowns,equations:r.equations,rank:r.rank,freeDof:r.freeDof,
      note:r.ok?(r.freeDof>0?'解けたが、駆動が足りず形が決まらない（自由度が'+r.freeDof+'残る）':'解けた（形が決まった）'):'閉じない（その入力では組み立てが成り立たない）',
      joints:Object.fromEntries(assemblyJoints.map(j=>[j.name,{value:round(r.joints[j.id].value),value2:j.value2!==undefined?round(r.joints[j.id].value2):undefined,value3:j.value3!==undefined?round(r.joints[j.id].value3):undefined}]))};
    if(r.ok&&p.apply!==false){for(const j of assemblyJoints){const x=r.joints[j.id];j.value=x.value;if(j.value2!==undefined)j.value2=x.value2;if(j.value3!==undefined)j.value3=x.value3;}applyAssemblyToBodies();}
    return out;}});
// 姿勢つきの干渉（成分どうし。親子は除く）。いま体が置かれている位置（mesh.matrixWorld）で、Manifold の交差体積を数える
function posedInterference(minVol){
  const byComp=new Map();for(const c of components){byComp.set(c.id,c.idxs.map(i=>bodies.find(b=>b.colorIdx===i)).filter(Boolean));}
  const ids=[...byComp.keys()],hits=[];
  const related=(a,b)=>{const ca=componentById(a),cb=componentById(b);return ca.parentId===b||cb.parentId===a;};
  for(let i=0;i<ids.length;i++)for(let j=i+1;j<ids.length;j++){
    if(related(ids[i],ids[j]))continue;let vol=0;
    for(const A of byComp.get(ids[i]))for(const B of byComp.get(ids[j])){
      const bA=new THREE.Box3().setFromObject(A.mesh),bB=new THREE.Box3().setFromObject(B.mesh);if(!bA.intersectsBox(bB))continue;
      let a=null,b=null,r=null;try{A.mesh.updateMatrixWorld();B.mesh.updateMatrixWorld();a=geomToManifold(A.mesh.geometry.clone().applyMatrix4(A.mesh.matrixWorld));b=geomToManifold(B.mesh.geometry.clone().applyMatrix4(B.mesh.matrixWorld));r=Manifold.intersection(a,b);vol+=r.volume?r.volume():r.getProperties().volume;}catch(_){}finally{for(const x of[a,b,r])if(x)try{x.delete();}catch(_){}}
    }
    if(vol>minVol)hits.push({a:componentById(ids[i]).name,b:componentById(ids[j]).name,volume_mm3:round(vol,3)});
  }
  return hits.sort((x,y)=>y.volume_mm3-x.volume_mm3);
}
reg({id:'motion.sweep',group:'assembly',readonly:true,summary:'動作解析。駆動する関節を from→to に steps 点で振り、各点で閉ループを解き（前の解を次の初期値にして同じ組み方を追う）、解けたか・出力の範囲・自由度・特異点(dead point)・枝の乗り換え・速度比・点の軌跡・干渉を表で返す。終わると元の姿勢に戻す。閉ループが無い木だけの組み立てでも、駆動の範囲・干渉・範囲オーバーを見られる',
  params:{driver:'駆動する関節の名前（第2自由度は "名前:1"）',from:'',to:'',steps:'点数(既定13, 最大73)',out:'出力として見る関節（速度比・出力範囲）',track:'[{name,comp,p:[x,y,z]}] 軌跡を取る点（設計姿勢のワールド座標）',interference:'true で各点の干渉(成分どうし)も数える（遅い）',contacts:'true で各点の接触セットの違反も出す（contact.set）',min_volume:'干渉とみなす最小体積 mm3(既定 1)'},
  example:{driver:'クランク',from:0,to:360,steps:37,out:'ロッカー',track:[{name:'先端',comp:'カプラ',p:[10,5,0]}],interference:false},
  async run(p){const driverName=need(p,'driver'),steps=Math.max(2,Math.min(73,num(p.steps,13)));const dj=jointOf(driverName.split(':')[0]);
    const {comps,joints}=kinInputs();const saved=assemblyJoints.map(j=>({v:j.value,v2:j.value2,v3:j.value3}));
    const outJ=p.out?jointOf(p.out):null;const track=(p.track||[]).map(t=>({name:t.name,comp:compOf(t.comp).id,p:v3(t.p,null)}));
    let S;
    if(assemblyLoops.length){S=KIN().sweep(comps,joints,assemblyLoops,{driver:driverName.includes(':')?dj.id+':'+driverName.split(':')[1]:dj.id,from:num(p.from,0),to:num(p.to,1),steps,out:outJ?outJ.id:undefined,track:track.length?track:undefined,links:kinLinks(p)});}
    else{ // 木だけ: 駆動を振り、範囲オーバーと軌跡を見る（閉ループの解は無い）
      const rows=[];const from=num(p.from,0),to=num(p.to,1);for(let i=0;i<steps;i++){const v=from+(to-from)*i/(steps-1);const jj=joints.map(j=>Object.assign({},j));const t=jj.find(j=>j.id===dj.id);const slot=driverName.includes(':')?+driverName.split(':')[1]:0;if(slot===0)t.value=v;else if(slot===1)t.value2=v;else t.value3=v;KIN().applyLinks(jj,kinLinks(p)); /*GEAR-LINKS*/
        const fw=KIN().forward(comps,jj);const row={input:+v.toFixed(6),ok:true,residual:0};if(track.length)row.track=track.map(tk=>({name:tk.name,p:KIN().apply(fw.get(tk.comp)||KIN().I4(),tk.p).map(x=>+x.toFixed(4))}));
        if(outJ){const o=jj.find(j=>j.id===outJ.id);row.output=+o.value.toFixed(6);}rows.push(row);}
      S={steps:rows.length,solved:rows.length,reachable:{from,to},rows,singular:[],branchJump:[],note:'閉ループが無いので、駆動を振って軌跡を取っただけ（連立は解いていない）'};}
    // 干渉: 各点で姿勢を作って数える（体が実際に動く）。最後に元へ戻す
    if(p.interference&&S.rows.length){const minv=num(p.min_volume,1);const slot=driverName.includes(':')?+driverName.split(':')[1]:0;
      for(const row of S.rows){if(!row.ok||!row.joints&&assemblyLoops.length)continue;
        if(row.joints){for(const j of assemblyJoints){const x=row.joints[j.id];if(x!==undefined)j.value=x;}}else{if(slot===0)dj.value=row.input;else if(slot===1)dj.value2=row.input;else dj.value3=row.input;}
        applyAssemblyToBodies();const hits=posedInterference(minv);row.interference=hits.length;if(hits.length)row.worst=hits[0];}
      S.interferenceSteps=S.rows.filter(r=>r.interference>0).length;
    }
    if(p.contacts&&S.rows.length){ /*CONTACT-SWEEP*/ const slotC=driverName.includes(':')?+driverName.split(':')[1]:0;
      for(const row of S.rows){if(!row.ok)continue;if(row.joints)setRowPose(row,false);else{if(slotC===0)dj.value=row.input;else if(slotC===1)dj.value2=row.input;else dj.value3=row.input;applyAssemblyToBodies();}row.contacts=contactViolationsNow();}
      S.contactSteps=S.rows.filter(r=>r.contacts&&r.contacts.length>0).length;}
    assemblyJoints.forEach((j,i)=>{j.value=saved[i].v;if(saved[i].v2!==undefined)j.value2=saved[i].v2;if(saved[i].v3!==undefined)j.value3=saved[i].v3;});applyAssemblyToBodies();
    // 表を短くする: 行は多いと読みにくいので、要約と、間引いた行を返す
    const every=Math.max(1,Math.floor(S.rows.length/13));
    return{driver:driverName,from:num(p.from,0),to:num(p.to,1),steps:S.steps,solved:S.solved,reachable:S.reachable,failedFirst:S.failedFirst??null,outputRange:S.outputRange||null,
      singular:S.singular,branchJump:S.branchJump,maxResidual:S.maxResidual,interferenceSteps:S.interferenceSteps??null,note:S.note||null,
      rows:S.rows.filter((r,i)=>i%every===0||i===S.rows.length-1).map(r=>Object.assign({input:r.input,ok:r.ok,output:r.output,ratio:r.ratio,freeDof:r.freeDof,track:r.track,interference:r.interference,limitViolations:r.limitViolations},p.contacts?{contacts:r.contacts}:{})),...(p.contacts?{contactSteps:S.contactSteps}:{})};}});
reg({id:'kinematics.sample',group:'assembly',summary:'四節リンク（クランクロッカー）の見本を作る。体は4本の棒（クランク・カプラ・ロッカー・地面）。a=30,b=80,c=60,d=70。作ったあと motion.sweep で駆動 "クランク" を振れる',
  params:{a:'クランク長(既定30)',b:'カプラ長(既定80)',c:'ロッカー長(既定60)',d:'地面長(既定70)',theta:'設計姿勢のクランク角°(既定20)'},example:{},
  run(p){const a=num(p.a,30),b=num(p.b,80),c=num(p.c,60),d=num(p.d,70),th=num(p.theta,20)*Math.PI/180;
    const A=[a*Math.cos(th),a*Math.sin(th)],dx=d-A[0],dy=-A[1],L=Math.hypot(dx,dy);if(L>b+c||L<Math.abs(b-c))throw new Error('この寸法では設計姿勢が閉じない（|b-c|<=L<=b+c）');
    const x=(b*b-c*c+L*L)/(2*L),h=Math.sqrt(Math.max(0,b*b-x*x)),ux=dx/L,uy=dy/L,B=[A[0]+x*ux-h*uy,A[1]+x*uy+h*ux];
    const bar=(p0,p1,label)=>{const len=Math.hypot(p1[0]-p0[0],p1[1]-p0[1]),ang=Math.atan2(p1[1]-p0[1],p1[0]-p0[0]);const sk=addSketchData('front',0,[{type:'poly',closed:true,pts:[[0,-4],[len,-4],[len,4],[0,4]].map(q=>[p0[0]+q[0]*Math.cos(ang)-q[1]*Math.sin(ang),p0[1]+q[0]*Math.sin(ang)+q[1]*Math.cos(ang)])}]);
      if(!runOp({type:'extrude',sketchId:sk.id,depth:6,mode:'new',label:label}))throw new Error(label+'を作れない');return bodies[bodies.length-1];};
    const crank=bar([0,0],A,'クランク'),coupler=bar(A,B,'カプラ'),rocker=bar([d,0],B,'ロッカー'),ground=bar([0,0],[d,0],'地面');
    const cc=(name,body,parent)=>{const c0={id:stableId('component'),name,parentId:parent?parent.id:null,idxs:[body.colorIdx],visible:true,locked:false,frame:null};components.push(c0);return c0;};
    const g=cc('地面',ground,null),k=cc('クランク',crank,g),cp=cc('カプラ',coupler,k),r=cc('ロッカー',rocker,g);
    const J=(name,par,ch,pp)=>{const j={id:stableId('joint'),name,parentId:par.id,childId:ch.id,type:'revolute',p:[pp[0],pp[1],0],d:[0,0,1],min:-720,max:720,value:0};assemblyJoints.push(j);ch.parentId=par.id;};
    J('クランク軸',g,k,[0,0]);J('クランク先端',k,cp,A);J('ロッカー軸',g,r,[d,0]);
    assemblyLoops.push({id:'カプラ先端',kind:'pin',a:{comp:cp.id,p:[B[0],B[1],0],d:[0,0,1]},b:{comp:r.id,p:[B[0],B[1],0],d:[0,0,1]}});
    applyAssemblyToBodies();fitView();return{components:components.map(c=>c.name),joints:assemblyJoints.map(j=>j.name),loops:assemblyLoops.map(l=>l.id),design:{A:A.map(x=>round(x,3)),B:B.map(x=>round(x,3))}};}});
// ---- 歯車・ラック・カム・分解図・動作スタディ（第3波 K / 2026-12-17）----------------------------------
// 関節リンク joint.link: kind 無し=今までの線形（target = source×ratio+offset）。gear / rack / cam は kinematics-core の linkValue が計算する。
const LINK_KIND_HELP={linear:'線形（target = source×ratio + offset）',gear:'歯車（teethA:teethB の歯数比。external=逆回転 / internal=同方向）',rack:'ラック＆ピニオン（回転→直動。変位 = 半径 × 角度[rad]）',cam:'カム（回転角の関数として 従節の変位を与える）'};
function linkSummary(l){const s=assemblyJointById(l.sourceId),t=assemblyJointById(l.targetId);
  const o={id:l.id,kind:l.kind||'linear',source:s?s.name:l.sourceId,target:t?t.name:l.targetId,ratio:round(l.ratio,6),offset:round(l.offset,6),enabled:l.enabled!==false};
  if(l.kind==='gear'){o.teethA=l.teethA;o.teethB=l.teethB;o.mesh=l.mesh;}
  if(l.kind==='rack'){o.radius=round(KIN().rackRadius(l),6);if(l.module!==undefined){o.module=l.module;o.teeth=l.teeth;}}
  if(l.kind==='cam')o.profile=l.profile;return o;}
reg({id:'joint.link',group:'assembly',summary:'関節リンク（ある関節の値で別の関節を動かす）。action: add / list / remove / set。kind: linear（線形。ratio と offset）/ gear（歯車。teethA・teethB・mesh=external|internal。歯数比から ratio=∓teethA/teethB。offset=位相°）/ rack（ラック。source=回転 revolute → target=直動 prismatic。radius か module+teeth。変位=半径×角度[rad]）/ cam（カム。profile = segments か points）。循環と、1つの target に2本のリンクは断る',
  params:{action:'add|list|remove|set（省略=list）',id:'リンクの id（remove/set/任意で add）',source:'動かす元の関節',target:'動く側の関節',kind:'linear|gear|rack|cam（省略=linear）',ratio:'linear の倍率',offset:'足す値（°か mm）',
    teethA:'gear: source 側の歯数',teethB:'gear: target 側の歯数',mesh:'gear: external（逆回転・既定）| internal（同方向）',radius:'rack: ピニオンのピッチ円半径 mm（負で逆向き）',module:'rack: モジュール（radius の代わり）',teeth:'rack: ピニオンの歯数（module と一緒に）',
    profile:'cam: {period?:360, base?:0, segments:[{from,to,lift,curve:"harmonic|cycloidal|poly345"}]} か {points:[[角度,変位],...], interp:"linear|smooth"}。segments は各区間で 直前の変位から lift（区間の終わりの変位 mm）へ動き、区間の外は止まる',enabled:'set: true/false'},
  example:{action:'add',source:'ギア1軸',target:'ギア2軸',kind:'gear',teethA:20,teethB:40,mesh:'external'},
  run(p){const act=p.action||'list';
    if(act==='list')return{count:jointLinks.length,links:jointLinks.map(linkSummary),kinds:LINK_KIND_HELP};
    if(act==='remove'){let l=p.id?jointLinks.find(x=>x.id===p.id):(p.target?jointLinks.find(x=>x.targetId===jointOf(p.target).id):null);if(!l)throw new Error('消すリンクが無い（id か target を指定）');jointLinks=jointLinks.filter(x=>x!==l);applyAssemblyToBodies();return{removed:l.id};}
    if(act==='set'){const l=jointLinks.find(x=>x.id===p.id);if(!l)throw new Error('リンク「'+p.id+'」が無い');if(p.enabled!==undefined)l.enabled=!!p.enabled;if(p.offset!==undefined)l.offset=num(p.offset,l.offset);applyAssemblyToBodies();return linkSummary(l);}
    if(act!=='add')throw new Error('action は add/list/remove/set');
    const s=jointOf(need(p,'source')),t=jointOf(need(p,'target'));if(s===t)throw new Error('source と target は別の関節');
    if(jointLinks.some(l=>l.targetId===t.id))throw new Error('target「'+t.name+'」には既にリンクがある（1つの target に1本）');
    if(linkWouldCycle(s.id,t.id,[...jointLinks,{sourceId:s.id,targetId:t.id}]))throw new Error('循環するリンクは作れない');
    const kind=p.kind||'linear';if(!KIN().LINK_KINDS.includes(kind))throw new Error('kind は '+KIN().LINK_KINDS.join('/'));
    const extra=KIN().normalizeLinkExtra(Object.assign({},p,{kind}));
    const rev=x=>x.type==='revolute';
    if(kind==='gear'&&!(rev(s)&&rev(t)))throw new Error('gear は回転(revolute)どうし。source='+s.type+' target='+t.type);
    if(kind==='rack'&&!(rev(s)&&t.type==='prismatic'))throw new Error('rack は source=回転(revolute) → target=直動(prismatic)。source='+s.type+' target='+t.type);
    if(kind==='cam'&&!(rev(s)&&(t.type==='prismatic'||rev(t))))throw new Error('cam は source=回転(revolute) → target=直動(prismatic)か揺れ(revolute)。source='+s.type+' target='+t.type);
    const l={id:p.id?String(p.id):stableId('jlink'),sourceId:s.id,targetId:t.id,ratio:1,offset:num(p.offset,0),enabled:true};
    if(!validStableId(l.id)||jointLinks.some(x=>x.id===l.id))throw new Error('リンクの id が不正か重複: '+l.id);
    if(kind==='linear')l.ratio=num(p.ratio,1);
    else{Object.assign(l,extra);l.ratio=kind==='gear'?KIN().gearRatio(l):kind==='rack'?KIN().rackRadius(l)*Math.PI/180:1;}
    jointLinks.push(l);applyAssemblyToBodies();refreshAssemblyUI();return linkSummary(l);}});
// ---- 歯車・ラック・カムの形 ---------------------------------------------------------------------------
function gearFrame(p){ // 中心 center、軸 axis、2次元の x 方向 dir。{origin,n,u}
  const n=new THREE.Vector3().fromArray(v3(p.axis,[0,0,1]));if(n.length()<1e-9)throw new Error('axis は 0 でない向き');n.normalize();
  const dflt=Math.abs(n.x)>0.9?[0,0,1]:[1,0,0],u=new THREE.Vector3().fromArray(v3(p.dir,dflt));u.addScaledVector(n,-u.dot(n));if(u.length()<1e-9)throw new Error('dir は axis と平行でない向き');u.normalize();
  return{origin:v3(p.center,[0,0,0]),n:n.toArray(),u:u.toArray()};}
function profileBody(frame,shapes,depth,name){ // 輪郭の多角形（と穴）を押し出して体にする。成分はまだ作らない
  const sk=REG.get('sketch.create').run({plane:'front',frame,shapes});REG.get('extrude').run({sketch:sk.sketchId,depth,mode:'new',label:name});
  return bodies[bodies.length-1];}
function makeComponent(body,name,p){if(p.component===false)return null;return REG.get('component.create').run({name,bodies:[idxOf(body)],parent:p.parent});}
function boreShape(p){const d=num(p.bore,0);return d>0?[{type:'circle',cx:0,cy:0,r:d/2}]:[];}
reg({id:'gear.create',group:'gear',summary:'インボリュート平歯車を作る（B-repの体＋成分）。module(m)・歯数(z)・圧力角(既定20°)・厚み・穴径。歯先円=m(z+2)、ピッチ円=m·z、歯底円=m(z−2.5)（径）。歯底から基礎円までは半径方向の直線（歯元の丸みは付けない）。2枚を噛み合わせるなら joint.gear_pair が早い',
  params:{module:'モジュール m (mm)',teeth:'歯数 z（6〜500）',pressureAngle:'圧力角°(既定20)',thickness:'厚み mm(既定10)',bore:'穴の直径 mm(省略=穴なし)',center:'[x,y,z] 歯車の中心（軸の始点側の面）',axis:'[x,y,z] 軸（既定 [0,0,1]。厚みはこの向きへ）',dir:'歯の基準の向き（既定 x。歯の1つが dir を向く）',phase:'位相° (dirから回す)',name:'名前',component:'false で成分を作らない',parent:'親の成分'},
  example:{module:2,teeth:20,thickness:8,bore:6,center:[0,0,0],axis:[0,0,1],name:'ギア1'},
  run(p){const m=num(p.module,NaN),z=Math.round(num(p.teeth,NaN)),th=num(p.thickness,10);if(!(th>0))throw new Error('thickness は正の数');
    const G=KIN().gearOutline({module:m,teeth:z,pressureAngle:num(p.pressureAngle,20),rot:num(p.phase,0)*Math.PI/180});
    if(num(p.bore,0)>=G.rootDiameter-2*m)throw new Error('穴(bore)が大きすぎる（歯底円の内側に 1m 以上の肉を残す）');
    const name=String(p.name||('ギア m'+m+' z'+z));const frame=gearFrame(p);
    const body=profileBody(frame,[{type:'poly',closed:true,pts:G.pts},...boreShape(p)],th,name);body.name=name;
    const comp=makeComponent(body,name,p);
    return{body:idxOf(body),name,component:comp?comp.name:null,componentId:comp?comp.id:null,module:m,teeth:z,pressureAngle:G.pressureAngle,pitchDiameter:round(G.pitchDiameter,4),tipDiameter:round(G.tipDiameter,4),rootDiameter:round(G.rootDiameter,4),baseDiameter:round(G.baseDiameter,4),
      toothHeight:round(G.toothHeight,4),outlinePoints:G.pts.length,outlineArea_mm2:round(KIN().polyArea(G.pts)-(num(p.bore,0)>0?Math.PI*(p.bore/2)**2:0),3),thickness:th,center:frame.origin,axis:frame.n,dir:frame.u};}});
reg({id:'rack.create',group:'gear',summary:'直線歯のラックを作る（B-repの体＋成分）。ピッチ線が center を通り、歯は up 側（axis × dir の向き）。長さ = 歯数 × π·m。ピニオンは ピッチ線から半径 r だけ離して置く',
  params:{module:'モジュール m',teeth:'歯数',pressureAngle:'圧力角°(既定20)',thickness:'厚み mm(既定10)',baseHeight:'歯底から下の厚み mm(既定 2m)',center:'[x,y,z] 最初の歯の中心のピッチ線上の点',axis:'[x,y,z] 厚みの向き（既定 z）',dir:'長さの向き（既定 x）',name:'名前',component:'false で成分なし',parent:'親の成分'},
  example:{module:2,teeth:10,thickness:8,center:[0,0,0],name:'ラック'},
  run(p){const m=num(p.module,NaN),n=Math.round(num(p.teeth,NaN)),th=num(p.thickness,10);if(!(th>0))throw new Error('thickness は正の数');
    const R=KIN().rackOutline({module:m,teeth:n,pressureAngle:num(p.pressureAngle,20),baseHeight:p.baseHeight});const name=String(p.name||('ラック m'+m+' z'+n));
    const body=profileBody(gearFrame(p),[{type:'poly',closed:true,pts:R.pts}],th,name);body.name=name;const comp=makeComponent(body,name,p);const fr=gearFrame(p);
    return{body:idxOf(body),name,component:comp?comp.name:null,componentId:comp?comp.id:null,module:m,teeth:n,length:round(R.length,4),circularPitch:round(R.circularPitch,4),center:fr.origin,axis:fr.n,dir:fr.u,area_mm2:round(KIN().polyArea(R.pts),3)};}});
reg({id:'cam.create',group:'gear',summary:'円板カムを作る（B-repの体＋成分）。輪郭は joint.link の cam と同じ profile から作る（profile を渡すか、link=リンクid）。従節は followerAngle の向きにある直動/揺れの棒。follower: knife=先が点（輪郭=基礎円+変位）/ roller=ローラ（ローラ半径だけ内側へ）。カムが θ° 回ると従節は s(θ) だけ動く',
  params:{profile:'cam の profile（joint.link と同じ）',link:'cam リンクの id（profile の代わり）',baseRadius:'基礎円の半径 mm',follower:'knife|roller',rollerRadius:'ローラ半径 mm',followerAngle:'従節の向き°（dir から反時計。既定0）',thickness:'厚み mm',bore:'穴径 mm',center:'[x,y,z]',axis:'[x,y,z]',dir:'[x,y,z]',samples:'輪郭の点数(既定360)',name:'名前',component:'false で成分なし',parent:'親の成分'},
  example:{profile:{segments:[{from:0,to:120,lift:10,curve:'cycloidal'},{from:120,to:180,lift:10},{from:180,to:300,lift:0,curve:'cycloidal'}]},baseRadius:20,thickness:6,bore:6,name:'カム'},
  run(p){let prof=p.profile;if(p.link){const l=jointLinks.find(x=>x.id===p.link);if(!l||l.kind!=='cam')throw new Error('cam のリンク「'+p.link+'」が無い');prof=l.profile;}
    const th=num(p.thickness,8);if(!(th>0))throw new Error('thickness は正の数');
    const C=KIN().camOutline({profile:prof,baseRadius:num(p.baseRadius,NaN),follower:p.follower==='roller'?'roller':'knife',rollerRadius:num(p.rollerRadius,0),followerAngle:num(p.followerAngle,0),samples:p.samples});
    const name=String(p.name||'カム');const frame=gearFrame(p);const body=profileBody(frame,[{type:'poly',closed:true,pts:C.pts},...boreShape(p)],th,name);body.name=name;const comp=makeComponent(body,name,p);
    return{body:idxOf(body),name,component:comp?comp.name:null,componentId:comp?comp.id:null,baseRadius:num(p.baseRadius,0),minRadius:round(C.minRadius,4),maxRadius:round(C.maxRadius,4),lift:round(C.lift,4),area_mm2:round(C.area,3),follower:p.follower==='roller'?'roller':'knife',center:frame.origin,axis:frame.n,dir:frame.u,profile:C.profile};}});
reg({id:'joint.gear_pair',group:'gear',summary:'噛み合う歯車2枚を一度に作る。台座(成分)の上に 歯車1・歯車2 を 中心距離 = m(z1+z2)/2 で置き、回転関節2本と gear リンク（歯数比 ∓z1/z2）を付ける。歯車1の関節を回すと 歯車2が逆向きに z1/z2 倍回る。台座は ground で既存の成分を指定でき、省略すると薄い台座の板も作る',
  params:{module:'モジュール m',teeth1:'歯車1の歯数',teeth2:'歯車2の歯数',pressureAngle:'圧力角°(既定20)',thickness:'厚み mm',bore:'穴径 mm',center:'歯車1の中心[x,y,z]',axis:'軸（既定 z）',dir:'歯車1→歯車2 の向き（既定 x）',name:'名前の前につける語(既定 ギア)',ground:'台座にする既存の成分（省略=板を作る）',min:'関節の下限°(既定-3600)',max:'関節の上限°(既定3600)'},
  example:{module:2,teeth1:20,teeth2:40,thickness:8,bore:6,center:[0,0,0]},
  run(p){const m=num(p.module,NaN),z1=Math.round(num(p.teeth1,NaN)),z2=Math.round(num(p.teeth2,NaN)),th=num(p.thickness,10);
    const base=Object.assign({},p,{component:true});const fr=gearFrame(p),U=new THREE.Vector3().fromArray(fr.u),N=new THREE.Vector3().fromArray(fr.n),O=new THREE.Vector3().fromArray(fr.origin);
    const dist=m*(z1+z2)/2,c2=O.clone().addScaledVector(U,dist),pre=String(p.name||'ギア');
    let ground=null;const A=KIN().gearOutline({module:m,teeth:z1,pressureAngle:num(p.pressureAngle,20)}),B=KIN().gearOutline({module:m,teeth:z2,pressureAngle:num(p.pressureAngle,20)});
    if(p.ground!==undefined)ground=compOf(p.ground);
    else{const pad=m*2,plateT=Math.max(2,m),r1=A.tipDiameter/2,r2=B.tipDiameter/2,hh=Math.max(r1,r2)+pad;
      const V=new THREE.Vector3().crossVectors(N,U);const org=O.clone().addScaledVector(N,-plateT);
      const pb=profileBody({origin:org.toArray(),n:fr.n,u:fr.u},[{type:'poly',closed:true,pts:[[-r1-pad,-hh],[dist+r2+pad,-hh],[dist+r2+pad,hh],[-r1-pad,hh]]}],plateT,pre+'台座');pb.name=pre+'台座';
      ground=REG.get('component.create').run({name:pre+'台座',bodies:[idxOf(pb)]});ground=compOf(ground.id);}
    const rot2=((Math.PI-Math.PI/z2)%(2*Math.PI/z2)+2*Math.PI/z2)%(2*Math.PI/z2)*180/Math.PI; // 歯車2は、歯車1の歯が向かってくる所が歯と歯の間になる位相
    const g1=REG.get('gear.create').run({module:m,teeth:z1,pressureAngle:p.pressureAngle,thickness:th,bore:p.bore,center:O.toArray(),axis:fr.n,dir:fr.u,phase:0,name:pre+'1 z'+z1,parent:ground.id});
    const g2=REG.get('gear.create').run({module:m,teeth:z2,pressureAngle:p.pressureAngle,thickness:th,bore:p.bore,center:c2.toArray(),axis:fr.n,dir:fr.u,phase:rot2,name:pre+'2 z'+z2,parent:ground.id});
    const jn=(g,c,nm)=>REG.get('joint.add').run({name:nm,type:'revolute',parent:ground.id,child:g.componentId,p:c.toArray(),d:fr.n,min:num(p.min,-3600),max:num(p.max,3600)});
    const j1=jn(g1,O,pre+'1軸'),j2=jn(g2,c2,pre+'2軸');
    const lk=REG.get('joint.link').run({action:'add',source:j1.id,target:j2.id,kind:'gear',teethA:z1,teethB:z2,mesh:'external'});
    applyAssemblyToBodies();
    return{ground:ground.name,gear1:g1,gear2:g2,joints:[j1.name,j2.name],link:lk,centerDistance:round(dist,4),ratio:round(lk.ratio,6),phase2_deg:round(rot2,4)};}});
// ---- 分解図（表示だけを動かす）-----------------------------------------------------------------------
// 成分の本当の位置・関節の値・保存済みの形は変えない。applyPose の最後で、成分の体の表示の行列に平行移動を掛けるだけ。
//   factor 0 なら何もしない（行列は完全に元のまま）。保存は使った時だけ（project の explode）。
const EXPLODE_MODES={radial:'全体の中心から放射',axis:'axis の向きに成分を並べる',joint:'関節の軸の向きに子の成分をずらす'};
function explodeInfoOut(){const st=explodeState;if(!st)return{active:false};
  const E=ckExplodeCompute();const per=[];if(E)for(const[id,v]of E){const c=componentById(id);if(c)per.push({component:c.name,center:v.c0.toArray().map(x=>round(x,3)),offset:v.off.toArray().map(x=>round(x,3))});}
  return{active:true,factor:st.factor,mode:st.mode,axis:st.axis,spacing:st.spacing,lines:st.lines!==false,offsets:Object.fromEntries(Object.entries(st.offsets||{}).map(([id,v])=>[componentById(id)?.name||id,v])),components:per};}
reg({id:'assembly.explode',group:'assembly',summary:'分解図。成分を離して見せる（表示だけ。成分の本当の位置・関節の値・保存済みの形は変わらず、assembly.explode_reset か factor:0 で完全に元の位置）。mode: radial（全体の中心から放射）/ axis（axis の向きに成分を並べる）/ joint（関節の軸の向きに、子を親から順にずらす）。渡した項目だけ更新される。使った時だけプロジェクトに保存。引き出し線 lines=true で、元の位置と分解位置を点線で結ぶ。図面（三面図・六面図・断面）は分解した状態で出る',
  params:{factor:'量（0=元のまま。1=基準の間隔。0〜10）',mode:'radial|axis|joint',axis:'[x,y,z] mode=axis の向き（既定 x）',spacing:'mm。axis/joint の間隔、radial の追加の離れ（既定=全体の大きさの25%）',offsets:'{成分の名前:[dx,dy,dz]} 手動の追加（factor 倍される）。null で全部消す',lines:'引き出し線を出す(既定 true)'},
  example:{factor:1,mode:'radial',lines:true},
  run(p){const st=explodeState||{factor:0,mode:'radial',axis:[1,0,0],spacing:null,offsets:{},lines:true};
    if(p.factor!==undefined){const f=num(p.factor,NaN);if(!(f>=0&&f<=10))throw new Error('factor は 0〜10');st.factor=f;}
    if(p.mode!==undefined){if(!EXPLODE_MODES[p.mode])throw new Error('mode は '+Object.keys(EXPLODE_MODES).join('/'));st.mode=p.mode;}
    if(p.axis!==undefined){const a=v3(p.axis,null);if(Math.hypot(...a)<1e-9)throw new Error('axis は 0 でない向き');st.axis=a;}
    if(p.spacing!==undefined){st.spacing=p.spacing===null?null:num(p.spacing,NaN);if(st.spacing!==null&&!(st.spacing>=0))throw new Error('spacing は 0 以上');}
    if(p.offsets!==undefined){if(p.offsets===null)st.offsets={};else{if(typeof p.offsets!=='object')throw new Error('offsets は {成分名:[dx,dy,dz]}');for(const[k,v]of Object.entries(p.offsets)){const c=compOf(k);st.offsets[c.id]=v3(v,null);}}}
    if(p.lines!==undefined)st.lines=!!p.lines;
    explodeState=st;applyAssemblyToBodies();try{ckExplodeUiSync();}catch(_){}
    return explodeInfoOut();}});
reg({id:'assembly.explode_reset',group:'assembly',summary:'分解図を戻す（成分の表示が元の位置に完全に戻り、保存からも分解の項目が消える）',params:{},example:{},
  run(){const had=!!explodeState;explodeState=null;ckExplodeLinesClear();applyAssemblyToBodies();try{ckExplodeUiSync();}catch(_){}return{reset:true,hadExplode:had};}});
reg({id:'assembly.explode_info',group:'assembly',readonly:true,summary:'いまの分解図の設定と、成分ごとの元の中心と移動量',params:{},example:{},run(){return explodeInfoOut();}});
// ---- 動作スタディ（時間つきの表と軌跡）---------------------------------------------------------------
// 木＋関節リンク（歯車・ラック・カム）＋閉ループの全部を解き、駆動を from→to に duration 秒で振った時の 関節値・追跡点の位置・速度・加速度の表を作る。
let lastStudy=null;
function jointKeys(){const seen=new Map(),m=new Map();for(const j of assemblyJoints){let k=j.name||j.id;if(seen.has(k))k=k+'#'+j.id.slice(-4);seen.set(k,1);m.set(j.id,k);}return m;}
function studyRun(p){
  let limitsUsed=null;if(p.range==='limits'){const R0=limitsRun(Object.assign({},p,{driver:need(p,'driver')}));reachJointsRestore(reachJointsSave());limitsUsed={lo:R0.S.lo,hi:R0.S.hi,negative:R0.S.negative.reason,positive:R0.S.positive.reason};p=Object.assign({},p,{from:R0.S.lo,to:R0.S.hi});} // 範囲を探索結果の端にする
  const driverName=need(p,'driver'),dj=jointOf(String(driverName).split(':')[0]),steps=Math.max(2,Math.min(1000,Math.round(num(p.steps,37))));
  const track=(p.track||[]).map((t,i)=>({name:String(t.name||('点'+(i+1))),comp:compOf(t.comp).id,p:v3(t.p,null)}));for(const t of track)if(!t.p)throw new Error('track の p が要る');
  const{comps,joints}=kinInputs();const slot=String(driverName).includes(':')?String(driverName).split(':')[1]:null;
  const S=KIN().study(comps,joints,assemblyLoops,{driver:slot?dj.id+':'+slot:dj.id,from:num(p.from,0),to:num(p.to,1),steps,duration:num(p.duration,1),track,links:kinLinks(p.links===false?p:Object.assign({},p,{links:true}))});
  const km=jointKeys(),keyOf=k=>k.startsWith('joint:')?'joint:'+(km.get(k.slice(6))||k.slice(6)):k;
  const mapObj=o=>o?Object.fromEntries(Object.entries(o).map(([k,v])=>[keyOf(k),v])):o;
  const rows=S.rows.map(r=>({t:r.t,input:r.input,ok:r.ok,residual:r.residual,joints:r.joints?Object.fromEntries(Object.entries(r.joints).map(([id,v])=>[km.get(id)||id,v])):null,
    track:r.track?Object.fromEntries(r.track.map(q=>[q.name,q.p])):null,velocity:mapObj(r.velocity),acceleration:mapObj(r.acceleration)}));
  const max={velocity:mapObj(S.max.velocity),acceleration:mapObj(S.max.acceleration),min:mapObj(S.max.value.min),max:mapObj(S.max.value.max)};
  const out={driver:driverName,from:S.from,to:S.to,steps:S.steps,solved:S.solved,duration:S.duration,joints:[...km.values()],tracks:track.map(t=>t.name),
    units:Object.fromEntries(assemblyJoints.map(j=>[km.get(j.id),j.type==='prismatic'?'mm':'°'])),loops:assemblyLoops.length,links:jointLinks.filter(l=>l.enabled!==false).length,max,rows,
    note:S.solved<S.steps?'閉じない点がある（'+(S.steps-S.solved)+' 点）。その行の ok は false':null};
  if(p.contacts){ /*CONTACT-STUDY*/ const saved=reachJointsSave(),inv=new Map([...km].map(([id,k])=>[k,id]));
    try{for(const row of out.rows){if(!row.ok||!row.joints)continue;for(const j of assemblyJoints){const v=row.joints[km.get(j.id)];if(v!==undefined)j.value=v;}applyAssemblyToBodies();row.contacts=contactViolationsNow();}}finally{reachJointsRestore(saved);}
    out.contactSteps=out.rows.filter(r=>r.contacts&&r.contacts.length>0).length;}
  if(limitsUsed)out.range={source:'limits',from:round(limitsUsed.lo,6),to:round(limitsUsed.hi,6),negative:limitsUsed.negative,positive:limitsUsed.positive};
  lastStudy=out;return out;}
const STUDY_PARAMS={driver:'駆動する関節の名前',from:'',to:'',steps:'刻み数(既定37, 最大1000)',duration:'from→to にかける時間 s(既定1)',track:'[{name,comp,p:[x,y,z]}] 追跡する点（設計姿勢のワールド座標）',links:'false で関節リンクを無視',contacts:'true で各刻みの接触セットの違反も出す（contact.set）',range:"'limits' で from/to を 関節限界の探索(joint.limits)の両端にする（from/to は無視。contacts:true なら接触も考慮）"};
reg({id:'motion.study',group:'assembly',readonly:true,summary:'動作スタディ。駆動を from→to に duration 秒で振り、木＋関節リンク（歯車・ラック・カム）＋閉ループの全部を解いて、刻みごとの時刻・全関節の値・追跡点の位置・速度・加速度（時間についての差分）の表と、最大値を返す。終わっても姿勢は動かさない',
  params:STUDY_PARAMS,example:{driver:'クランク軸',from:0,to:360,steps:73,duration:2,track:[{name:'先端',comp:'カプラ',p:[10,5,0]}]},
  run(p){return studyRun(p);}});
function studyCsv(S){
  const jn=S.joints.filter(k=>S.rows.some(r=>r.joints&&k in r.joints)),tn=S.tracks,cols=['t[s]','input'];
  jn.forEach(k=>cols.push(k+'['+S.units[k]+']'));jn.forEach(k=>cols.push('v_'+k+'['+S.units[k]+'/s]'));jn.forEach(k=>cols.push('a_'+k+'['+S.units[k]+'/s2]'));
  tn.forEach(k=>cols.push(k+'_x[mm]',k+'_y[mm]',k+'_z[mm]'));tn.forEach(k=>cols.push('speed_'+k+'[mm/s]'));cols.push('ok');
  const q=v=>String(v).includes(',')||String(v).includes('"')?'"'+String(v).replace(/"/g,'""')+'"':String(v);const f=v=>v===undefined||v===null?'':String(v);
  const lines=[cols.map(q).join(',')];
  for(const r of S.rows){const c=[r.t,r.input];
    jn.forEach(k=>c.push(r.joints?f(r.joints[k]):''));jn.forEach(k=>c.push(r.velocity?f(r.velocity['joint:'+k]):''));jn.forEach(k=>c.push(r.acceleration?f(r.acceleration['joint:'+k]):''));
    tn.forEach(k=>{const P=r.track&&r.track[k];c.push(P?P[0]:'',P?P[1]:'',P?P[2]:'');});
    tn.forEach(k=>{const vx=r.velocity&&r.velocity['track:'+k+':x'];c.push(vx===undefined?'':round(Math.hypot(r.velocity['track:'+k+':x'],r.velocity['track:'+k+':y'],r.velocity['track:'+k+':z']),6));});
    c.push(r.ok?1:0);lines.push(c.map(q).join(','));}
  return{content:lines.join('\n')+'\n',columns:cols.length,rows:S.rows.length};
}
function studySvg(S,o){
  const W=num(o.width,900),H1=240,H2=num(o.height,360),M=48,plane=o.plane||'xy',ax={x:0,y:1,z:2},[a0,a1]=[ax[plane[0]],ax[plane[1]]];
  const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const colors=['#d94841','#2563eb','#16a34a','#d97706','#7c3aed','#0891b2','#be185d','#4b5563'];
  const jn=(o.joints&&o.joints.length?o.joints:S.joints).filter(k=>S.rows.some(r=>r.joints&&k in r.joints));const ok=S.rows.filter(r=>r.ok&&r.joints);
  const t0=S.rows[0].t,t1=S.rows[S.rows.length-1].t||1,tx=t=>M+(W-2*M)*((t-t0)/((t1-t0)||1));
  let svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+W+'" height="'+(H1+H2+60)+'" viewBox="0 0 '+W+' '+(H1+H2+60)+'" font-family="sans-serif" font-size="11">\n<rect width="100%" height="100%" fill="#fff"/>\n';
  svg+='<text x="'+M+'" y="16" font-size="13">関節の値 - 時間（各線は自分の最小〜最大を 0〜1 に正規化。凡例に範囲）  駆動 '+esc(S.driver)+' '+S.from+'→'+S.to+' / '+S.duration+' s</text>\n';
  svg+='<g class="axes"><line x1="'+M+'" y1="'+(H1+20)+'" x2="'+(W-M)+'" y2="'+(H1+20)+'" stroke="#999"/><line x1="'+M+'" y1="24" x2="'+M+'" y2="'+(H1+20)+'" stroke="#999"/></g>\n';
  jn.forEach((k,i)=>{const vs=ok.map(r=>r.joints[k]),mn=Math.min(...vs),mx=Math.max(...vs),sp=(mx-mn)||1;
    const pts=ok.map(r=>tx(r.t).toFixed(2)+','+(H1+20-(H1-4)*((r.joints[k]-mn)/sp)).toFixed(2)).join(' ');
    svg+='<polyline class="joint" data-name="'+esc(k)+'" fill="none" stroke="'+colors[i%colors.length]+'" stroke-width="1.6" points="'+pts+'"/>\n';
    svg+='<text x="'+(M+6)+'" y="'+(34+i*13)+'" fill="'+colors[i%colors.length]+'">'+esc(k)+'  '+round(mn,3)+' 〜 '+round(mx,3)+' '+esc(S.units[k])+'</text>\n';});
  const y0=H1+50;svg+='<text x="'+M+'" y="'+(y0+4)+'" font-size="13">追跡点の軌跡（'+plane.toUpperCase()+' 面。mm）</text>\n';
  const all=[];for(const t of S.tracks)for(const r of S.rows)if(r.track&&r.track[t])all.push(r.track[t]);
  if(all.length){const xs=all.map(q=>q[a0]),ys=all.map(q=>q[a1]),mnx=Math.min(...xs),mxx=Math.max(...xs),mny=Math.min(...ys),mxy=Math.max(...ys),sc=Math.min((W-2*M)/((mxx-mnx)||1),(H2-30)/((mxy-mny)||1));
    const X=v=>M+(v-mnx)*sc,Y=v=>y0+H2-(v-mny)*sc;
    S.tracks.forEach((t,i)=>{const pts=S.rows.filter(r=>r.track&&r.track[t]).map(r=>X(r.track[t][a0]).toFixed(2)+','+Y(r.track[t][a1]).toFixed(2)).join(' ');
      svg+='<polyline class="trace" data-name="'+esc(t)+'" fill="none" stroke="'+colors[i%colors.length]+'" stroke-width="1.6" points="'+pts+'"/>\n';
      svg+='<text x="'+(W-M-120)+'" y="'+(y0+16+i*13)+'" fill="'+colors[i%colors.length]+'">'+esc(t)+'</text>\n';});}
  else svg+='<text x="'+M+'" y="'+(y0+30)+'" fill="#888">追跡点が指定されていない（track を渡す）</text>\n';
  return{content:svg+'</svg>\n',elements:{joints:jn.length,traces:S.tracks.length}};}
reg({id:'motion.study_export',group:'assembly',readonly:true,summary:'動作スタディを書き出す。format: csv（時刻・関節値・速度・加速度・追跡点の列）/ json（motion.study と同じ）/ svg（関節値-時間のグラフ＋追跡点の軌跡の線）。driver 等を渡すとそこで計算し直し、省略すると直前の motion.study の結果を使う。中身を content で返す（ファイルに書くのは呼び出し側。画面は保存ボタン）',
  params:Object.assign({format:'csv|json|svg（既定 csv）',plane:'svg の軌跡の面 xy|xz|yz（既定 xy）',joints:'svg に描く関節の名前の配列（既定=全部）'},STUDY_PARAMS),example:{format:'csv',driver:'クランク軸',from:0,to:360,steps:37,duration:2},
  run(p){const fmt=p.format||'csv';if(!['csv','json','svg'].includes(fmt))throw new Error('format は csv/json/svg');
    const S=p.driver!==undefined?studyRun(p):lastStudy;if(!S)throw new Error('先に motion.study するか、driver を渡す');
    if(fmt==='csv'){const c=studyCsv(S);return{format:'csv',mime:'text/csv',columns:c.columns,rows:c.rows,content:c.content};}
    if(fmt==='json')return{format:'json',mime:'application/json',rows:S.rows.length,content:JSON.stringify(S)};
    const v=studySvg(S,p);return{format:'svg',mime:'image/svg+xml',elements:v.elements,content:v.content};}});
// 追跡点の軌跡をシーンに残す（折れ線）。保存は save:true の時だけ
reg({id:'motion.trace',group:'assembly',summary:'追跡点の軌跡を折れ線として3Dに残す。action: add（駆動を振って軌跡を作る。name・comp・p・driver・from・to・steps）/ clear（name 省略=全部）/ list。save:true にするとプロジェクトに保存され、開き直しても残る',
  params:{action:'add|clear|list（既定 add）',name:'名前',comp:'成分',p:'[x,y,z] 設計姿勢のワールド座標',driver:'駆動する関節',from:'',to:'',steps:'(既定73)',color:'#rrggbb',save:'true で保存'},
  example:{action:'add',name:'先端',comp:'カプラ',p:[10,5,0],driver:'クランク軸',from:0,to:360,steps:73},
  run(p){const act=p.action||'add';
    if(act==='list')return{count:motionTraces.length,traces:motionTraces.map(t=>({name:t.name,points:t.pts.length,color:t.color,save:!!t.save}))};
    if(act==='clear'){const n=motionTraces.length;ckTraceClear(p.name);return{cleared:n-motionTraces.length};}
    if(act!=='add')throw new Error('action は add/clear/list');
    const name=String(p.name||('軌跡'+(motionTraces.length+1)));
    const S=studyRun({driver:need(p,'driver'),from:p.from,to:p.to,steps:p.steps!==undefined?p.steps:73,duration:1,track:[{name,comp:need(p,'comp'),p:need(p,'p')}],links:p.links});
    const pts=S.rows.filter(r=>r.track&&r.track[name]).map(r=>r.track[name]);if(pts.length<2)throw new Error('軌跡の点が取れない（閉じない？）');
    ckTraceClear(name);motionTraces.push({name,pts,color:/^#[0-9a-f]{6}$/i.test(p.color||'')?p.color:'#e11d48',save:!!p.save});ckTraceDraw();
    return{name,points:pts.length,save:!!p.save,bbox:{min:[0,1,2].map(i=>round(Math.min(...pts.map(q=>q[i])),3)),max:[0,1,2].map(i=>round(Math.max(...pts.map(q=>q[i])),3))}};}});
// ---- 接触セットとリーチ点（第4波 K / 2026-12-18）----------------------------------------------------
// 接触セット: 「どの成分どうしが触れてよいか／いけないか」。mode: avoid=触れてはいけない（距離 clearance 以上）/ allow=触れてよい / touch=触れ続ける（距離・めり込みが tol 以内）。
// 距離は いまの姿勢の三角形メッシュ（world）から、貫入は Manifold の交差体積（動作解析の干渉と同じ仕組み）から出す。保存は使った時だけ。
const CONTACT_MODES={avoid:'触れてはいけない（距離 clearance mm 以上）',allow:'触れてよい（接触を違反に数えない）',touch:'触れ続ける（距離とめり込みが tol mm 以内）'};
function ctSets(){return window.__ckContactSets||(window.__ckContactSets=[]);}
function ctComps(x,label){const arr=Array.isArray(x)?x:[x];if(!arr.length||arr.some(v=>v===undefined||v===null))throw new Error(label+' は成分（または成分の配列）');return arr.map(compOf);}
function ctBodies(ids){const out=[];for(const id of ids){const c=componentById(id);if(!c)continue;for(const i of c.idxs){const b=bodies.find(x=>x.colorIdx===i);if(b&&b.mesh&&b.mesh.visible!==false)out.push(b);}}return out;}
function worldTris(b){b.mesh.updateMatrixWorld(true);const g=b.mesh.geometry,pos=g.getAttribute('position'),ix=g.index,e=b.mesh.matrixWorld.elements,n=ix?ix.count:pos.count,out=new Float64Array(n*3);
  for(let k=0;k<n;k++){const i=ix?ix.getX(k):k,x=pos.getX(i),y=pos.getY(i),z=pos.getZ(i);out[k*3]=e[0]*x+e[4]*y+e[8]*z+e[12];out[k*3+1]=e[1]*x+e[5]*y+e[9]*z+e[13];out[k*3+2]=e[2]*x+e[6]*y+e[10]*z+e[14];}return out;}
function ctPair(A,B,need){ // 2つの体の いまの姿勢での 距離・貫入
  const bA=new THREE.Box3().setFromObject(A.mesh),bB=new THREE.Box3().setFromObject(B.mesh);
  const gap=Math.sqrt(['x','y','z'].reduce((s,k)=>{const g=Math.max(bA.min[k]-bB.max[k],bB.min[k]-bA.max[k],0);return s+g*g;},0));
  const info={distance:gap,volume:0,depth:0,on_a:null,on_b:null,approx:false};
  const ta=worldTris(A),tb=worldTris(B);
  if(gap>0&&gap>=need+1e-9&&ta.length*tb.length>4e8){info.approx=true;return info;} // 十分離れていて重い時は箱の距離（下限）で済ませる
  const r=KIN().triSoupDistance(ta,tb);info.distance=r.distance;info.on_a=r.on_a;info.on_b=r.on_b;
  if(gap===0){ // 箱が重なる: 交差体積
    let a=null,b=null,x=null;try{a=geomToManifold(A.mesh.geometry.clone().applyMatrix4(A.mesh.matrixWorld));b=geomToManifold(B.mesh.geometry.clone().applyMatrix4(B.mesh.matrixWorld));x=Manifold.intersection(a,b);info.volume=x.volume?x.volume():x.getProperties().volume;}catch(_){}finally{for(const o of[a,b,x])if(o)try{o.delete();}catch(_){}}
    if(info.volume>1e-6){const ov=['x','y','z'].map(k=>Math.min(bA.max[k],bB.max[k])-Math.max(bA.min[k],bB.min[k]));info.depth=Math.min(...ov);info.distance=0;}}
  return info;}
function ctEval(set){
  const as=ctBodies(set.a),bs=ctBodies(set.b),need=Math.max(num(set.clearance,0),num(set.tol,0.01));
  let best=null;
  for(const A of as)for(const B of bs){if(A===B)continue;const i=ctPair(A,B,need);const key=[i.volume>1e-6?0:1,i.volume>1e-6?-i.depth:i.distance];
    if(!best||key[0]<best.key[0]||(key[0]===best.key[0]&&key[1]<best.key[1]))best={key,i,A,B};}
  if(!best)return{set:set.name,id:set.id,mode:set.mode,ok:true,note:'体が無い（非表示か空の成分）',distance_mm:null};
  const v=KIN().contactVerdict(set,best.i),i=best.i;
  const pos=i.on_a&&i.on_b?i.on_a.map((x,k)=>round((x+i.on_b[k])/2,3)):null;
  return{set:set.name,id:set.id,mode:set.mode,ok:v.ok,why:v.why||null,distance_mm:round(i.distance,4),penetration_mm3:round(i.volume,3),depth_mm:round(i.depth,4),position:pos,pair:[componentForBody(best.A)?.name||best.A.name,componentForBody(best.B)?.name||best.B.name],approx:i.approx||undefined};}
function ctCheckAll(which){const list=which?ctSets().filter(s=>s.id===which||s.name===which):ctSets();if(which&&!list.length)throw new Error('接触セット「'+which+'」が無い');return list.map(ctEval);}
function ctView(s){return{id:s.id,name:s.name,mode:s.mode,a:s.a.map(i=>componentById(i)?.name||i),b:s.b.map(i=>componentById(i)?.name||i),clearance:s.clearance,tol:s.tol};}
reg({id:'contact.set',group:'assembly',summary:'接触セット（どの成分どうしが触れてよいか／いけないか）の追加・一覧・削除・変更。action: add / list / remove / set。mode: avoid=触れてはいけない（既定。距離 clearance mm 以上）/ allow=触れてよい（接触を違反に数えない）/ touch=触れ続ける（距離・めり込みが tol mm 以内）。a と b は成分（または成分の配列）。保存は使った時だけ',
  params:{action:'add|list|remove|set（省略=list）',id:'id か名前（remove/set）',name:'名前',a:'成分 または [成分,...]',b:'成分 または [成分,...]',mode:'avoid|allow|touch',clearance:'avoid の最小距離 mm(既定0=貫入しない)',tol:'touch の許容 mm(既定0.01)'},
  example:{action:'add',name:'腕と胴',a:'腕',b:'胴',mode:'avoid',clearance:3},
  run(p){const act=p.action||'list';
    if(act==='list')return{count:ctSets().length,sets:ctSets().map(ctView),modes:CONTACT_MODES};
    const find=()=>{const s=ctSets().find(x=>x.id===p.id||x.name===p.id||x.name===p.name);if(!s)throw new Error('接触セット「'+(p.id||p.name)+'」が無い');return s;};
    if(act==='remove'){const s=find();window.__ckContactSets=ctSets().filter(x=>x!==s);ckContactMarks([]);return{removed:s.name};}
    const mode=p.mode;if(mode!==undefined&&!CONTACT_MODES[mode])throw new Error('mode は avoid/allow/touch');
    if(act==='set'){const s=find();if(p.a!==undefined)s.a=ctComps(p.a,'a').map(c=>c.id);if(p.b!==undefined)s.b=ctComps(p.b,'b').map(c=>c.id);if(mode)s.mode=mode;
      if(p.clearance!==undefined)s.clearance=Math.max(0,num(p.clearance,0));if(p.tol!==undefined)s.tol=Math.max(0,num(p.tol,0.01));if(p.name&&p.name!==s.name)s.name=String(p.name).slice(0,80);return ctView(s);}
    if(act!=='add')throw new Error('action は add/list/remove/set');
    const a=ctComps(need(p,'a'),'a').map(c=>c.id),b=ctComps(need(p,'b'),'b').map(c=>c.id);if(a.length===1&&b.length===1&&a[0]===b[0])throw new Error('a と b は別の成分');
    const s={id:stableId('contact'),name:String(p.name||('接触'+(ctSets().length+1))).slice(0,80),a,b,mode:mode||'avoid',clearance:Math.max(0,num(p.clearance,0)),tol:Math.max(0,num(p.tol,0.01))};
    if(ctSets().some(x=>x.name===s.name))throw new Error('同じ名前の接触セットがある: '+s.name);
    ctSets().push(s);return ctView(s);}});
reg({id:'contact.check',group:'assembly',readonly:true,summary:'いまの姿勢で、接触セットが満たされているかを調べる。違反ごとに 成分の組・最小距離・貫入（体積と深さの目安）・位置を返す。highlight:true で違反した体を赤い枠で示す（false で消す）',
  params:{set:'接触セットの id か名前（省略=全部）',all:'true で 満たしているものも返す',highlight:'true で赤い枠（既定 false）'},example:{},
  run(p){const res=ctCheckAll(p.set),bad=res.filter(r=>!r.ok);if(p.highlight!==undefined)ckContactMarks(p.highlight?bad:[]);
    return{sets:ctSets().length,violations:bad.length,ok:bad.length===0,results:p.all?res:bad};}});
function contactViolationsNow(){return ctCheckAll().filter(r=>!r.ok).map(r=>({set:r.set,pair:r.pair,why:r.why,distance_mm:r.distance_mm,position:r.position}));}
function setRowPose(row,byName){ // 動作解析の1行の関節値を、実際の関節に入れる（呼び出し側が戻す）
  if(row.joints)for(const j of assemblyJoints){const k=byName?(j.name):j.id;const v=row.joints[k];if(v!==undefined)j.value=v;}
  applyAssemblyToBodies();}
// ---- リーチ点（可達範囲）
let lastReach=null;
function reachSpecFrom(p){
  const pt=need(p,'point');const comp=compOf(need(pt,'comp')),P=v3(pt.p,null);if(!P)throw new Error('point.p は [x,y,z]');
  const joints=(need(p,'joints')).map(j=>{const jj=jointOf(need(j,'joint'));return{id:jj.id,name:jj.name,min:num(j.min,jj.min),max:num(j.max,jj.max),steps:num(j.steps,9)};});
  if(!joints.length)throw new Error('joints が空');for(const j of joints)if(j.min>j.max)throw new Error('範囲が逆: '+j.name);
  return{point:{comp:comp.id,p:P,compName:comp.name},joints,samples:p.samples,seed:p.seed};}
function reachJointsSave(){return assemblyJoints.map(j=>({v:j.value,v2:j.value2,v3:j.value3}));}
function reachJointsRestore(s){assemblyJoints.forEach((j,i)=>{j.value=s[i].v;if(s[i].v2!==undefined)j.value2=s[i].v2;if(s[i].v3!==undefined)j.value3=s[i].v3;});applyAssemblyToBodies();}
reg({id:'reach.sample',group:'assembly',readonly:true,summary:'リーチ点（可達範囲）。成分上の点（工具先端など）が、関節の範囲内で届く位置の集まりを作る。joints の範囲を格子（steps）か samples 個のランダムで振り、各点で順運動学（関節リンクも、閉ループがあれば解く）→点の位置を集める。外接箱・点の数・密度（個/mm3）を返す。contacts:true で、接触セット(avoid)に違反する姿勢の点を除く（遅い・閉ループは解かず木の値で見る）。姿勢は元に戻す',
  params:{point:'{comp:成分, p:[x,y,z]} 設計姿勢のワールド座標',joints:'[{joint,min,max,steps}] 動かす関節と範囲',samples:'ランダムの数（指定すると格子でなくランダム。最大20000）',seed:'乱数の種',contacts:'true で接触セットの違反を除く',return_points:'true で点を最大2000個返す'},
  example:{point:{comp:'リンク2',p:[160,0,0]},joints:[{joint:'肩',min:0,max:90,steps:19},{joint:'肘',min:-120,max:120,steps:25}]},
  run(p){const spec=reachSpecFrom(p);const{comps,joints}=kinInputs();const saved=reachJointsSave();let rejected=0;
    if(p.contacts){const byId=new Map(assemblyJoints.map(j=>[j.id,j]));spec.accept=(vals)=>{for(const[k,v]of Object.entries(vals))byId.get(k).value=v;applyAssemblyToBodies();return ctCheckAll().every(r=>r.ok);};}
    let S;try{S=KIN().reachSample(comps,joints,assemblyLoops,kinLinks(p),spec);}finally{reachJointsRestore(saved);}
    lastReach={spec:{point:spec.point,joints:spec.joints},points:S.points,count:S.count};
    const out={count:S.count,total:S.total,failed:S.failed,rejectedByContacts:S.rejected,bbox:S.bbox?{min:S.bbox.min.map(x=>round(x,3)),max:S.bbox.max.map(x=>round(x,3)),size:S.bbox.size.map(x=>round(x,3))}:null,density_per_mm3:S.density_per_mm3,point:spec.point.compName+' '+JSON.stringify(spec.point.p)};
    if(p.return_points)out.points=S.points.slice(0,2000).map(s=>({p:s.p.map(x=>round(x,3)),q:s.q.map(x=>round(x,3))}));return out;}});
reg({id:'reach.query',group:'assembly',summary:'目標点が届くか。直前の reach.sample のサンプルの最近傍から、振る関節だけを動かして位置の誤差を詰める（減衰つき最小二乗の逆運動学の近似。範囲で止まる）。届けば 関節値と誤差、届かなければ 最近傍サンプルまでの距離を返す。apply:true で届いた関節値を姿勢に反映',
  params:{target:'[x,y,z]',tol:'届くとみなす誤差 mm(既定 0.001)',apply:'true で姿勢に反映',point:'省略=直前の reach.sample と同じ',joints:'省略=直前の reach.sample と同じ'},example:{target:[80,70,0],apply:true},
  run(p){const target=v3(need(p,'target'),null);if(!lastReach&&!(p.point&&p.joints))throw new Error('先に reach.sample する');
    let spec=lastReach?lastReach.spec:null,pts=lastReach?lastReach.points:null;
    if(p.point&&p.joints){spec=reachSpecFrom(p);const{comps,joints}=kinInputs();pts=KIN().reachSample(comps,joints,assemblyLoops,kinLinks(p),Object.assign({},spec,{samples:p.samples||400})).points;}
    const{comps,joints}=kinInputs();const r=KIN().reachQuery(comps,joints,assemblyLoops,kinLinks(p),spec,pts,target,{tol:num(p.tol,1e-3)});
    const nm=Object.fromEntries(spec.joints.map(j=>[j.id,j.name]));const named=o=>o?Object.fromEntries(Object.entries(o).map(([k,v])=>[nm[k]||k,round(v,5)])):null;
    const out={reachable:r.reachable,error_mm:r.error===null?null:+r.error.toExponential(3),joints:named(r.q),nearestSample:r.nearestSample?{distance_mm:round(r.nearestSample.distance,4),p:r.nearestSample.p.map(x=>round(x,3)),joints:named(r.nearestSample.q)}:null};
    if(!r.reachable)out.note='届かない（関節の範囲内では目標に近づけない）。最近傍のサンプルまでの距離を見る';
    if(p.apply&&r.reachable){for(const[id,v]of Object.entries(r.q)){const j=assemblyJoints.find(x=>x.id===id);if(j)j.value=clampAssemblyJoint(j,v);}applyAssemblyToBodies();out.applied=true;}
    return out;}});
reg({id:'reach.show',group:'assembly',summary:'リーチ点のサンプルを点群としてシーンに表示・消去する（固定撮影にも写る）。action: show / clear。保存はされない',
  params:{action:'show|clear（既定 show）',size:'点の大きさ mm(既定 2)',color:'#rrggbb'},example:{action:'show'},
  run(p){if((p.action||'show')==='clear'){ckReachClear();return{cleared:true};}if(!lastReach)throw new Error('先に reach.sample する');
    ckReachShow(lastReach.points,num(p.size,2),/^#[0-9a-f]{6}$/i.test(p.color||'')?p.color:'#2563eb');return{shown:lastReach.points.length};}});
// ---- 関節限界の探索（第5波 K）-----------------------------------------------------------------
// 駆動する関節を いまの値から 正・負へ動かし、実際に動ける範囲を機構から求める。止まる理由: 設計範囲 / 閉ループが解けない / 自由度が増える /
// 他の関節が自分の範囲を超える / 接触セット違反 / 干渉 / 出力が跳ぶ（枝の乗り換え）。計算は kinematics-core.js の limitsSearch。
const LIMIT_REASON_HELP={range:'設計範囲(min/max)の端',unsolvable:'閉ループが解けない（到達不能・伸びきり・特異）',dof:'自由度が増える（特異）',joint_limit:'他の関節が自分の範囲(min/max)に当たる',contact:'接触セットの違反',interference:'干渉',jump:'出力が跳ぶ（別の組み方へ移る）',max_steps:'刻みの上限に達した',start_invalid:'いまの姿勢がすでに条件を満たしていない'};
const LIMITS_PARAMS={driver:'駆動する関節の名前（第2自由度は "名前:1"。その場合は min / max で範囲を渡す）',step:'粗い刻み（既定=設計範囲/60）',tol:'精度（既定 0.0001）',contacts:'true で接触セット(contact.set)の違反でも止める',interference:'true で成分どうしの干渉でも止める（遅い）',maxSteps:'向きごとの刻みの上限(既定400)',links:'false で関節リンクを無視',min:'driver が第2自由度のときの下限',max:'driver が第2自由度のときの上限',min_volume:'干渉とみなす最小体積 mm3(既定 1)',goto:'lo|hi 探索のあと その端の姿勢へ動かす（省略=姿勢は動かさない）',apply:'true で goto 省略時は hi の端の姿勢へ動かす（既定 false=動かさない）'};
function limitsPose(jj){ // 核の状態（関節の値）を、実際の関節へ入れる（呼び出し側が戻す）。範囲では切らない
  const by=new Map(jj.map(j=>[j.id,j]));for(const j of assemblyJoints){const x=by.get(j.id);if(!x)continue;j.value=x.value;if(j.value2!==undefined&&x.value2!==undefined)j.value2=x.value2;if(j.value3!==undefined&&x.value3!==undefined)j.value3=x.value3;}
  applyAssemblyToBodies();}
function limitsRun(p){
  const driverName=need(p,'driver'),dj=jointOf(String(driverName).split(':')[0]),slot=String(driverName).includes(':')?String(driverName).split(':')[1]:null;
  const{comps,joints}=kinInputs();const saved=reachJointsSave();
  const spec={driver:slot?dj.id+':'+slot:dj.id,links:kinLinks(p),step:p.step===undefined?undefined:num(p.step,NaN),tol:p.tol===undefined?undefined:num(p.tol,NaN),maxSteps:p.maxSteps,min:p.min,max:p.max};
  if(spec.step!==undefined&&!(spec.step>0))throw new Error('step は 0 より大きい数');if(spec.tol!==undefined&&!(spec.tol>0))throw new Error('tol は 0 より大きい数');
  if(p.contacts)spec.contactCheck=(jj)=>{limitsPose(jj);const v=contactViolationsNow();return v.length?(v[0].set+'：'+(v[0].pair||[]).join(' ↔ ')+' '+v[0].why):null;};
  if(p.interference)spec.interferenceCheck=(jj)=>{limitsPose(jj);const h=posedInterference(num(p.min_volume,1));return h.length?(h[0].a+' と '+h[0].b+' が干渉（'+h[0].volume_mm3+' mm3）'):null;};
  let S;try{S=KIN().limitsSearch(comps,joints,assemblyLoops,spec);}finally{reachJointsRestore(saved);}
  return{S,dj,slot:slot?+slot:0,driverName};}
function limitsOut(R){
  const S=R.S,km=jointKeys(),side=d=>({limit:round(d.limit,6),reason:d.reason,reasonText:LIMIT_REASON_HELP[d.reason]||d.reason,detail:d.detail,step:d.at});
  const reached={};for(const[id,r]of Object.entries(S.reached)){const j=assemblyJoints.find(x=>x.id===id);if(j&&id!==R.dj.id)reached[km.get(id)||j.name]={min:round(r.min,4),max:round(r.max,4)};}
  const o={driver:R.driverName,unit:R.dj.type==='prismatic'?'mm':'°',start:round(S.start,6),startOk:S.startOk,design:S.design,negative:side(S.negative),positive:side(S.positive),lo:round(S.lo,6),hi:round(S.hi,6),width:round(S.width,6),
    narrowerThanDesign:S.narrowerThanDesign,deltaDesign:{lo:round(S.deltaDesign.lo,6),hi:round(S.deltaDesign.hi,6)},followers:reached,evals:S.evals,ms:S.ms,step:round(S.step,6),tol:S.tol};
  if(!S.startOk)o.note='いまの姿勢がすでに条件を満たしていない（'+S.negative.detail+'）。先に姿勢を直す';
  return o;}
let lastLimits=null;
reg({id:'joint.limits',group:'assembly',readonly:true,summary:'関節限界の探索。駆動する関節を いまの値から正・負の向きへ粗い刻みで進め（前の解を次の初期値にして追従）、止まる点を二分法で tol まで詰める。止まる理由: range=設計範囲(min/max)の端 / unsolvable=閉ループが解けない（到達不能・伸びきり・特異）/ dof=自由度が増える / joint_limit=連動して動く他の関節が自分の範囲に当たる（歯車などのリンク先も含む）/ contact=接触セット違反（contacts:true）/ interference=干渉（interference:true）/ jump=出力が跳ぶ。向きごとの限界と理由、全体の可動範囲 lo〜hi・幅、設計範囲との差、連動する関節の動く範囲を返す。goto:"lo"|"hi" で その端の姿勢へ動かして見られる（既定は姿勢を動かさない）',
  params:LIMITS_PARAMS,example:{driver:'クランク軸',contacts:true},
  run(p){const saved=reachJointsSave();let R;try{R=limitsRun(p);}catch(e){reachJointsRestore(saved);throw e;}
    reachJointsRestore(saved);const out=limitsOut(R);lastLimits={driver:R.driverName,lo:R.S.lo,hi:R.S.hi};
    const g=p.goto||(p.apply===true?'hi':null);
    if(g){if(g!=='lo'&&g!=='hi')throw new Error('goto は lo か hi');const side=g==='lo'?R.S.negative:R.S.positive;if(side.state){const jj=assemblyJoints.map(j=>Object.assign({id:j.id},side.state[j.id]||{value:j.value}));limitsPose(jj);out.movedTo={end:g,value:round(side.limit,6)};}}
    return out;}});
reg({id:'joint.limits_apply',group:'assembly',summary:'探索した可動範囲を、駆動した関節の min/max に反映する（履歴ではなく関節の値の直接の変更）。mode: tighten=設計範囲より狭い側だけ狭める（刻みの上限で止まった側は触らない）/ set=探索結果にそろえる。結果の before に元の min/max が入る。mode:"restore" と previous:{min,max} で元に戻せる。第2自由度には範囲が無いので反映できない',
  params:Object.assign({mode:'tighten|set|restore（既定 tighten）',previous:'restore のとき {min,max}'},LIMITS_PARAMS),example:{driver:'クランク軸',mode:'tighten'},
  run(p){const mode=p.mode||'tighten';if(!['tighten','set','restore'].includes(mode))throw new Error('mode は tighten/set/restore');
    const name=need(p,'driver');if(String(name).includes(':'))throw new Error('第2自由度には min/max が無い');const j=jointOf(name);const before={min:j.min,max:j.max};
    if(mode==='restore'){const pv=need(p,'previous');if(!(Number.isFinite(+pv.min)&&Number.isFinite(+pv.max)&&+pv.min<=+pv.max))throw new Error('previous は {min,max}');j.min=+pv.min;j.max=+pv.max;j.value=clampAssemblyJoint(j,j.value);applyAssemblyToBodies();return{driver:j.name,mode,before,after:{min:j.min,max:j.max},changed:before.min!==j.min||before.max!==j.max};}
    const saved=reachJointsSave();let R;try{R=limitsRun(Object.assign({},p,{driver:name}));}finally{reachJointsRestore(saved);}
    const S=R.S;if(!S.startOk)throw new Error('いまの姿勢がすでに条件を満たしていないので反映できない: '+S.negative.detail);
    const r6=v=>Math.round(v*1e6)/1e6;let nmin=j.min,nmax=j.max;
    if(mode==='set'){nmin=r6(S.lo);nmax=r6(S.hi);}
    else{if(S.negative.reason!=='range'&&S.negative.reason!=='max_steps')nmin=Math.max(j.min,r6(S.lo));if(S.positive.reason!=='range'&&S.positive.reason!=='max_steps')nmax=Math.min(j.max,r6(S.hi));}
    // 切り捨てで いまの値が範囲の外に出ないように
    if(Number.isFinite(S.start)){nmin=Math.min(nmin,S.start);nmax=Math.max(nmax,S.start);}
    j.min=nmin;j.max=nmax;j.value=clampAssemblyJoint(j,j.value);applyAssemblyToBodies();
    return{driver:j.name,mode,before,after:{min:j.min,max:j.max},changed:before.min!==j.min||before.max!==j.max,negative:{limit:round(S.lo,6),reason:S.negative.reason},positive:{limit:round(S.hi,6),reason:S.positive.reason}};}});
reg({id:'joint.limits_all',group:'assembly',readonly:true,summary:'駆動できる関節（固定でなく、歯車・ラック・カム等のリンクで決まる関節を除く）を順に探索して表にする。行ごとに 下限・上限・理由・設計範囲との差・連動して動く他の関節の範囲（閉ループの機構や歯車列で、駆動に連動する分）を返す。姿勢は動かさない',
  params:{step:LIMITS_PARAMS.step,tol:LIMITS_PARAMS.tol,contacts:LIMITS_PARAMS.contacts,interference:LIMITS_PARAMS.interference,maxSteps:LIMITS_PARAMS.maxSteps,links:LIMITS_PARAMS.links},example:{contacts:false},
  run(p){const links=kinLinks(p),driven=new Set((links||[]).filter(l=>l.enabled!==false).map(l=>l.targetId));const rows=[];const saved=reachJointsSave();
    try{for(const j of assemblyJoints){if(j.type==='fixed'||driven.has(j.id))continue;
      const R=limitsRun(Object.assign({},p,{driver:j.name}));reachJointsRestore(saved);const o=limitsOut(R);
      rows.push({joint:j.name,type:j.type,unit:o.unit,lo:o.lo,hi:o.hi,width:o.width,design:o.design,narrowerThanDesign:o.narrowerThanDesign,negativeReason:o.negative.reason,positiveReason:o.positive.reason,startOk:o.startOk,followers:o.followers,ms:o.ms});}}
    finally{reachJointsRestore(saved);}
    return{count:rows.length,rows,note:rows.length?null:'駆動できる関節が無い'};}});
// ---- 溶接フレーム（weldment）-----------------------------------------------------------------
// 部材 = 断面(プロファイル)を軸に沿って押し出した体。継手 = 留め(mitre)・突き合わせのくり抜き(cope)・そのまま(butt)。
// 部材の情報は、押し出しの op に weld:{...} を添えて持つ（op は任意のフィールドを保存・再生するので、保存形式は増えない）。
// 帳票は op から作る: frame.cutlist（部材・長さ・端の角度・質量）/ frame.welds（継手ごとの溶接長）。
const FRAME_PROFILES={
 'sqtube':{label:'角パイプ（正方形）',params:['w','t'],defaults:{w:40,t:3},shape:(P)=>[{type:'rect',x:-P.w/2,y:-P.w/2,w:P.w,h:P.w},{type:'rect',x:-P.w/2+P.t,y:-P.w/2+P.t,w:P.w-2*P.t,h:P.w-2*P.t}],area:P=>P.w*P.w-(P.w-2*P.t)**2,perim:P=>4*P.w,bbox:P=>[P.w,P.w]},
 'rtube':{label:'長方形パイプ（w×h）',params:['w','h','t'],defaults:{w:50,h:30,t:3},shape:(P)=>[{type:'rect',x:-P.w/2,y:-P.h/2,w:P.w,h:P.h},{type:'rect',x:-P.w/2+P.t,y:-P.h/2+P.t,w:P.w-2*P.t,h:P.h-2*P.t}],area:P=>P.w*P.h-(P.w-2*P.t)*(P.h-2*P.t),perim:P=>2*(P.w+P.h),bbox:P=>[P.w,P.h]},
 'rodtube':{label:'丸パイプ（外径 d）',params:['d','t'],defaults:{d:42.7,t:3},shape:(P)=>[{type:'circle',cx:0,cy:0,r:P.d/2},{type:'circle',cx:0,cy:0,r:P.d/2-P.t}],area:P=>Math.PI*((P.d/2)**2-(P.d/2-P.t)**2),perim:P=>Math.PI*P.d,bbox:P=>[P.d,P.d]},
 'bar':{label:'平鋼（w×t）',params:['w','t'],defaults:{w:40,t:6},shape:(P)=>[{type:'rect',x:-P.w/2,y:-P.t/2,w:P.w,h:P.t}],area:P=>P.w*P.t,perim:P=>2*(P.w+P.t),bbox:P=>[P.w,P.t]},
 'round':{label:'丸鋼（直径 d）',params:['d'],defaults:{d:16},shape:(P)=>[{type:'circle',cx:0,cy:0,r:P.d/2}],area:P=>Math.PI*(P.d/2)**2,perim:P=>Math.PI*P.d,bbox:P=>[P.d,P.d]},
 'angle':{label:'山形鋼 L（a×b×t）',params:['a','b','t'],defaults:{a:40,b:40,t:4},shape:(P)=>[{type:'poly',closed:true,pts:[[0,0],[P.a,0],[P.a,P.t],[P.t,P.t],[P.t,P.b],[0,P.b]].map(q=>[q[0]-P.a/2,q[1]-P.b/2])}],area:P=>P.a*P.t+(P.b-P.t)*P.t,perim:P=>2*(P.a+P.b),bbox:P=>[P.a,P.b]},
 'channel':{label:'溝形鋼 C（h×w×t）',params:['h','w','t'],defaults:{h:60,w:30,t:4},shape:(P)=>[{type:'poly',closed:true,pts:[[0,0],[P.w,0],[P.w,P.t],[P.t,P.t],[P.t,P.h-P.t],[P.w,P.h-P.t],[P.w,P.h],[0,P.h]].map(q=>[q[0]-P.w/2,q[1]-P.h/2])}],area:P=>P.w*P.t*2+(P.h-2*P.t)*P.t,perim:P=>4*P.w+2*P.h-2*P.t,bbox:P=>[P.w,P.h]},
 'cchan':{label:'溝形鋼 C（JIS風 h×b×tw×tf）',params:['h','w','tw','tf'],defaults:{h:100,w:50,tw:5,tf:7.5},shape:(P)=>[{type:'poly',closed:true,pts:[[0,0],[P.w,0],[P.w,P.tf],[P.tw,P.tf],[P.tw,P.h-P.tf],[P.w,P.h-P.tf],[P.w,P.h],[0,P.h]].map(q=>[q[0]-P.w/2,q[1]-P.h/2])}],area:P=>2*P.w*P.tf+(P.h-2*P.tf)*P.tw,perim:P=>4*P.w+2*P.h-2*P.tw,bbox:P=>[P.w,P.h]},
 'tee':{label:'T形鋼（h×b×tw×tf）',params:['h','w','tw','tf'],defaults:{h:50,w:50,tw:6,tf:6},shape:(P)=>{const b=P.w/2,w=P.tw/2,y=P.h/2,f=P.tf;return[{type:'poly',closed:true,pts:[[-b,y],[b,y],[b,y-f],[w,y-f],[w,-y],[-w,-y],[-w,y-f],[-b,y-f]]}];},area:P=>P.w*P.tf+(P.h-P.tf)*P.tw,perim:P=>2*P.w+2*P.h,bbox:P=>[P.w,P.h]},
 'hbeam':{label:'H形鋼（h×b×tw×tf）',params:['h','b','tw','tf'],defaults:{h:100,b:100,tw:6,tf:8},shape:(P)=>{const x=P.b/2,w=P.tw/2,y=P.h/2,f=P.tf;return[{type:'poly',closed:true,pts:[[-x,-y],[x,-y],[x,-y+f],[w,-y+f],[w,y-f],[x,y-f],[x,y],[-x,y],[-x,y-f],[-w,y-f],[-w,-y+f],[-x,-y+f]]}];},area:P=>2*P.b*P.tf+(P.h-2*P.tf)*P.tw,perim:P=>4*P.b+2*P.h-2*P.tw,bbox:P=>[P.b,P.h]}
};
const V3=(a)=>new THREE.Vector3(a[0],a[1],a[2]);
function frameProfile(name,params){const d=FRAME_PROFILES[name];if(!d)throw new Error('profile は '+Object.keys(FRAME_PROFILES).join('/'));const P=Object.assign({},d.defaults);for(const k of d.params)if(params&&params[k]!==undefined)P[k]=+params[k];
  for(const k of d.params)if(!(P[k]>0))throw new Error('profile「'+name+'」の '+k+' は正の数');
  if((name==='sqtube'&&P.t*2>=P.w)||(name==='rtube'&&P.t*2>=Math.min(P.w,P.h))||(name==='rodtube'&&P.t*2>=P.d))throw new Error('肉厚 t が大きすぎる（中が空にならない）');
  if((name==='cchan'||name==='tee')&&(P.tf*2>=P.h||P.tw>=P.w))throw new Error('板厚が大きすぎる（フランジ tf×2 < 高さ h、ウェブ tw < 幅）');
  return{def:d,P};}
// ---- 断面ライブラリ（2026-12-17 第3波）: 規格サイズの呼び・ユーザー定義断面・断面の幾何（面積・外周・重心）-------------------------
// 形状 shapes（rect / circle / poly）から 面積・外周・重心・外接箱を計算する。先頭が外形、2つ目以降は穴（引く）。
function shapeGeom(shapes){
  const one=(sh)=>{
    if(sh.type==='rect'){const A=sh.w*sh.h;return{A,P:2*(sh.w+sh.h),cx:sh.x+sh.w/2,cy:sh.y+sh.h/2,bb:[sh.x,sh.y,sh.x+sh.w,sh.y+sh.h]};}
    if(sh.type==='circle'){return{A:Math.PI*sh.r*sh.r,P:2*Math.PI*sh.r,cx:sh.cx,cy:sh.cy,bb:[sh.cx-sh.r,sh.cy-sh.r,sh.cx+sh.r,sh.cy+sh.r]};}
    if(sh.type==='poly'){const q=sh.pts;let a2=0,cx=0,cy=0,per=0,x0=1e99,y0=1e99,x1=-1e99,y1=-1e99;
      for(let i=0;i<q.length;i++){const[xa,ya]=q[i],[xb,yb]=q[(i+1)%q.length];const c=xa*yb-xb*ya;a2+=c;cx+=(xa+xb)*c;cy+=(ya+yb)*c;per+=Math.hypot(xb-xa,yb-ya);x0=Math.min(x0,xa);y0=Math.min(y0,ya);x1=Math.max(x1,xa);y1=Math.max(y1,ya);}
      const A=Math.abs(a2)/2;const k=a2===0?0:1/(3*a2);return{A,P:per,cx:cx*k,cy:cy*k,bb:[x0,y0,x1,y1]};}
    throw new Error('断面の図形は rect / circle / poly');};
  const g=shapes.map(one);const o=g[0];let A=o.A,mx=o.A*o.cx,my=o.A*o.cy,pt=o.P;
  for(let i=1;i<g.length;i++){A-=g[i].A;mx-=g[i].A*g[i].cx;my-=g[i].A*g[i].cy;pt+=g[i].P;}
  return{area:A,perimOuter:o.P,perimTotal:pt,cx:mx/A,cy:my/A,bbox:o.bb};}
const shiftShape=(sh,dx,dy)=>sh.type==='rect'?{type:'rect',x:sh.x+dx,y:sh.y+dy,w:sh.w,h:sh.h}:sh.type==='circle'?{type:'circle',cx:sh.cx+dx,cy:sh.cy+dy,r:sh.r}:{type:'poly',closed:true,pts:sh.pts.map(q=>[q[0]+dx,q[1]+dy])};
// 規格サイズの表（JIS風の呼び）。H/I/C は 高さ×幅×ウェブ厚×フランジ厚、L は 辺×辺×厚、T は 高さ×幅×ウェブ厚×フランジ厚、平鋼 FB は 幅×厚、丸棒 RB は 直径、
// 丸パイプ P は 外径×肉厚、角パイプ □ は 幅×高さ×肉厚。角の丸み（R）と内側の傾き（テーパ）は無視した平行フランジの近似。
const FRAME_STD_SRC={
 H:{profile:'hbeam',keys:['h','b','tw','tf'],label:'H形鋼',list:['100×100×6×8','125×125×6.5×9','150×150×7×10','175×175×7.5×11','200×200×8×12','250×250×9×14','300×300×10×15','148×100×6×9','194×150×6×9','200×100×5.5×8','250×125×6×9','300×150×6.5×9','350×175×7×11','400×200×8×13']},
 I:{profile:'hbeam',keys:['h','b','tw','tf'],label:'I形鋼',list:['100×75×5×8','125×75×5.5×9.5','150×75×5.5×9.5','200×100×7×10','250×125×7.5×12.5','300×150×8×13']},
 C:{profile:'cchan',keys:['h','w','tw','tf'],label:'溝形鋼',list:['75×40×5×7','100×50×5×7.5','125×65×6×8','150×75×6.5×10','180×75×7×10.5','200×80×7.5×11','250×90×9×13']},
 L:{profile:'angle',keys:['a','b','t'],label:'山形鋼',list:['25×25×3','30×30×3','40×40×3','40×40×5','50×50×4','50×50×6','65×65×6','75×75×6','75×75×9','90×90×7','100×100×7','100×100×10','125×125×10','130×130×9']},
 T:{profile:'tee',keys:['h','w','tw','tf'],label:'T形鋼',list:['50×50×6×6','60×60×6×6','75×75×7×7','100×100×8×8']},
 FB:{profile:'bar',keys:['w','t'],label:'平鋼',list:['25×3','32×4.5','40×6','50×6','50×9','65×6','75×9','100×9','100×12']},
 RB:{profile:'round',keys:['d'],label:'丸棒',list:['10','12','16','19','22','25','32']},
 P:{profile:'rodtube',keys:['d','t'],label:'丸パイプ',list:['27.2×2.3','31.8×2.0','34.0×2.3','42.7×2.3','42.7×3.2','48.6×2.3','48.6×3.2','60.5×2.3','60.5×3.2','76.3×2.8','89.1×3.2','101.6×3.2','114.3×3.5']},
 SQ:{profile:'sqtube',keys:['w','t'],label:'角パイプ（正方形）',list:['20×1.6','25×1.6','25×2.3','30×1.6','30×2.3','40×1.6','40×2.3','40×3.2','50×2.3','50×3.2','60×2.3','60×3.2','75×3.2','75×4.5','100×3.2','100×4.5','100×6']},
 RT:{profile:'rtube',keys:['w','h','t'],label:'角パイプ（長方形）',list:['50×30×2.3','60×30×2.3','75×45×2.3','80×40×2.3','80×40×3.2','100×50×3.2','100×50×4.5','150×100×4.5']}
};
function frameStdTable(){const rows=[];for(const[fam,d]of Object.entries(FRAME_STD_SRC))for(const s of d.list){const nums=s.split('×').map(Number);const size={};d.keys.forEach((k,i)=>size[k]=nums[i]);
  const label=fam==='RB'?'RB φ'+s:fam==='P'?'P φ'+s:fam==='SQ'?'□ '+nums[0]+'×'+nums[0]+'×'+nums[1]:fam==='RT'?'□ '+s:fam+' '+s;
  rows.push({name:label,family:fam,family_label:d.label,profile:d.profile,size});}return rows;}
// 呼び名 → {profile,size,name,standard}。表記ゆれ（× x X *、全角、φ Ø）を受ける。表に無い寸法でも形が読めれば受ける（standard:false）
function parseStdName(str){
  const t=String(str).trim().replace(/[０-９]/g,c=>String.fromCharCode(c.charCodeAt(0)-0xFEE0)).replace(/[xX*＊]/g,'×').replace(/[ΦØø⌀]/g,'φ');
  const m=t.match(/^(H|I|C|L|T|FB|RB|P|SQ|RT|SHS|RHS|CHS|□|φ)\s*(.*)$/i);if(!m)return null;
  const fam=m[1]==='φ'||m[1]==='□'?m[1]:m[1].toUpperCase();const rest=m[2].replace(/φ/g,'').replace(/\s/g,'');if(!rest)return null;
  const nums=rest.split('×').map(Number);if(nums.some(x=>!(x>0)))return null;
  let prof,keys,key=fam;
  if(fam==='SHS'||fam==='SQ'||fam==='□'||fam==='RT'||fam==='RHS'){
    if(nums.length===2){prof='sqtube';keys=['w','t'];key='SQ';}
    else if(nums.length===3){if(nums[0]===nums[1]){prof='sqtube';keys=['w','t'];nums.splice(1,1);key='SQ';}else{prof='rtube';keys=['w','h','t'];key='RT';}}
    else return null;}
  else if(fam==='φ'||fam==='P'||fam==='CHS'){if(nums.length===1&&fam==='φ'){prof='round';keys=['d'];key='RB';}else if(nums.length===2){prof='rodtube';keys=['d','t'];key='P';}else return null;}
  else{const d=FRAME_STD_SRC[fam];if(!d)return null;prof=d.profile;keys=d.keys.slice();key=fam;
    if(fam==='T'&&nums.length===3)nums.push(nums[2]);
    if(fam==='L'&&nums.length===2)nums.splice(1,0,nums[0]);
    if(nums.length!==keys.length)return null;}
  const size={};keys.forEach((k,i)=>size[k]=nums[i]);
  const standard=!!(FRAME_STD_SRC[key]&&FRAME_STD_SRC[key].list.includes(nums.join('×')));
  return{profile:prof,size,name:String(str).trim(),family:key,standard};}
// frame.member に渡る profile / size を決める。size が文字列（呼び名）、または profile が呼び名なら表から読む。
function resolveFrameProfile(p){
  let profile=p.profile,size=p.size,std=null;
  if(typeof size==='string'){std=parseStdName(size);if(!std)throw new Error('size「'+size+'」を規格の呼びとして読めない。例 H 100×100×6×8 / C 100×50×5×7.5 / L 50×50×6 / □ 50×50×3.2 / P φ48.6×2.3 / FB 50×6 / RB φ16');
    if(profile!==undefined&&profile!==std.profile&&!(typeof profile==='string'&&parseStdName(profile)))throw new Error('profile「'+profile+'」と呼び名「'+size+'」（'+std.profile+'）が食い違う');profile=std.profile;size=std.size;}
  else if(typeof profile==='string'&&!FRAME_PROFILES[profile]){std=parseStdName(profile);if(std){profile=std.profile;size=Object.assign({},std.size,size||{});}}
  return{profile,size,std};}
// ユーザー定義の断面（frame.profile_add）。部材に profileDef を持たせるので、保存→読み直しでも使える
function registerUserProfile(def){
  const{id,label,shapes}=def;const g=shapeGeom(shapes);
  FRAME_PROFILES[id]={label:label||id,params:[],defaults:{},user:true,shape:()=>shapes.map(sh=>JSON.parse(JSON.stringify(sh))),area:()=>g.area,perim:()=>g.perimOuter,bbox:()=>[g.bbox[2]-g.bbox[0],g.bbox[3]-g.bbox[1]]};
  return g;}
function ensureUserProfilesFromOps(){for(const o of ops){if(o.weld&&o.weld.kind==='member'&&o.weld.profileDef&&!FRAME_PROFILES[o.weld.profileDef.id])registerUserProfile(o.weld.profileDef);}}
function axisBasis(from,to,rollDeg){const a=V3(to).sub(V3(from));const L=a.length();if(L<1e-6)throw new Error('始点と終点が同じ');const n=a.clone().divideScalar(L);
  const ref=Math.abs(n.z)>0.9?new THREE.Vector3(1,0,0):new THREE.Vector3(0,0,1);let u=ref.clone().addScaledVector(n,-ref.dot(n)).normalize();
  if(rollDeg){u.applyAxisAngle(n,rollDeg*Math.PI/180);}return{n,u,L};}
function activeOps(){return ops.slice(0,activeHistoryCount()).filter(o=>!o.suppressed);} // 取り消した操作・抑制した操作は数えない
function weldOps(){ensureUserProfilesFromOps();return activeOps().filter(o=>o.weld);}
function weldMembers(){return weldOps().filter(o=>o.weld.kind==='member');}
function memberByName(name){const m=weldMembers().find(o=>o.weld.id===name);if(!m)throw new Error('部材「'+name+'」が無い。いまの部材: '+weldMembers().map(o=>o.weld.id).join(', '));return m;}
function memberBody(id){const op=memberByName(id);return bodies.find(b=>(b.sourceOps||[]).includes(ops.find(o=>o===op)||op))||bodies.find(b=>(b.sourceOps||[]).some(x=>x.weld&&x.weld.id===id&&x.weld.kind==='member'));}
function memberAxis(op){return{from:V3(op.weld.from),to:V3(op.weld.to),n:V3(op.weld.to).sub(V3(op.weld.from)).normalize(),L:V3(op.weld.to).distanceTo(V3(op.weld.from))};}
// ---- 動くプラモデル化（第14波）: 3Dプリントで組める可動モデルの解析と関節部品の寸法 --------------------------
// kit.plan（解析）・kit.joint（1つの関節の部品の寸法）・kit.build（全関節。apply:false＝報告だけ）。状態は持たず、保存形式に何も足さない。
const KIT_PRINTER={plate:[220,220,250],nozzle:0.4,layer:0.2,minWall:1.2,minFeature:0.8,clearance:0.2,scale:1};
function kitPrinter(p){const q=Object.assign({},KIT_PRINTER,(p&&p.printer)||{});
  if(!Array.isArray(q.plate)||q.plate.length!==3||!q.plate.every(v=>Number.isFinite(+v)&&+v>0))throw new Error('printer.plate は [幅,奥行,高さ] mm');q.plate=q.plate.map(Number);
  for(const k of ['nozzle','layer','minWall','minFeature','clearance','scale'])if(!(Number.isFinite(+q[k])&&+q[k]>=0))throw new Error('printer.'+k+' は 0 以上の数');else q[k]=+q[k];
  if(!(q.scale>0))throw new Error('printer.scale は 0 より大きい数');return q;}
function kitParts(){ // 成分ごとに1パーツ。成分の無い体は単独
  const vis=bodies.filter(b=>!b.robotHidden&&!b.kitProp),parts=[],byBody=new Map(); // kitProp: kit.fromPose が外した小物
  for(const c of components){const bs=c.idxs.map(i=>vis.find(b=>b.colorIdx===i)).filter(Boolean);if(!bs.length)continue;const pt={key:'c:'+c.id,name:c.name,compId:c.id,bodies:bs};parts.push(pt);for(const b of bs)byBody.set(b,pt);}
  for(const b of vis)if(!byBody.has(b)){const pt={key:'b:'+b.colorIdx,name:b.name,compId:null,bodies:[b]};parts.push(pt);byBody.set(b,pt);}
  parts.forEach((pt,i)=>{pt.no=i+1;pt.label='部品'+String(i+1).padStart(2,'0');const bb=new THREE.Box3();for(const b of pt.bodies)bb.union(new THREE.Box3().setFromObject(b.mesh));pt.bb=bb;});
  return{parts,byBody};}
function kitMinWall(b){ // 向かい合う平行な平面の最短距離（inspect.thickness と同じ考え方）。B-rep でなければ null
  const fs=(b.occtFaces||[]).filter(f=>f.planar&&f.normal&&f.center);let best=null;
  for(let i=0;i<fs.length;i++)for(let j=i+1;j<fs.length;j++){const a=fs[i],c=fs[j];if(a.normal.dot(c.normal)>-0.9999)continue;
    const d=Math.abs(c.center.clone().sub(a.center).dot(a.normal));if(d<1e-6)continue;if(best===null||d<best)best=d;}
  return best;}
function kitScale(p,parts){const q=kitPrinter(p);if(p&&p.targetHeight!==undefined){const th=+p.targetHeight;if(!(th>0))throw new Error('targetHeight は 0 より大きい mm');
  const bb=new THREE.Box3();for(const pt of parts)bb.union(pt.bb);const h=bb.max.y-bb.min.y;if(!(h>0))throw new Error('体が無い');q.scale=th/h;}return q;}
function kitPinDefault(j,part,q){ // 関節まわりの肉から: 子のパーツの、軸に垂直な方向の最小の幅の 40%（縮尺後）。最小 2.0mm
  const sz=part?part.bb.getSize(new THREE.Vector3()):new THREE.Vector3(10,10,10),d=new THREE.Vector3().fromArray(j.d).normalize();
  const w=[sz.x,sz.y,sz.z].filter((v,k)=>Math.abs(d.getComponent(k))<0.7);const m=(w.length?Math.min(...w):Math.min(sz.x,sz.y,sz.z))*q.scale;
  return Math.max(2,Math.round(m*0.4*10)/10);}
// 口の半径 m: m = 首の半径/cos t + 口の深さ(√(rs²−m²))×tan t + 隙間 を二分法で解く（くり返し代入は振動して収まらないことがあった）
function kitMouthR(nr,rs,t,c){const f=m=>nr/Math.cos(t)+Math.sqrt(Math.max(0,rs*rs-m*m))*Math.tan(t)+c-m;let lo=Math.min(nr+c,rs),hi=rs;if(f(hi)>0)return hi;if(f(lo)<=0)return lo;for(let i=0;i<60;i++){const mid=(lo+hi)/2;if(f(mid)>0)lo=mid;else hi=mid;}return hi;}
// ---- ボールジョイントの規格（第24波）: ボール径 D から比で決める。口＝mouth×D（既定 0.86）・隙間 clearance（既定 0.1）・首＝0.55×D 以上・受けの壁 ≥1.6・スリット2本（幅 0.7）
// 試し刷り（kit.coupon）で固さを合わせた値を kit.build の fit:{clearance,mouth} に入れる。fit が無くても、kit.fromPose の joints:'main'（既定）で作った模型はこの規格で作る
const KIT_FIT={clearance:0.1,mouth:0.86,neck:0.55,wall:1.6,slitW:0.7};
function kitFitOf(opt){const f=(opt&&opt.fit)||{};const n=(v,d)=>Number.isFinite(+v)&&+v>0?+v:d;return{clearance:n(f.clearance,KIT_FIT.clearance),mouth:Math.min(0.98,Math.max(0.6,n(f.mouth,KIT_FIT.mouth))),neck:n(f.neck,KIT_FIT.neck),wall:n(f.wall,KIT_FIT.wall),slitW:n(f.slitW,KIT_FIT.slitW)};}
function kitFitOn(opt){return !!(opt&&opt.fit)||!!(KIT_POSE.made&&KIT_POSE.made.stdFit);}
// 場所ごとの D の上限（目安: 首 Ø10・腰 Ø12・肩/股 Ø7・そのほか Ø6）。入る範囲で大きく
function kitFitCap(name){return /首/.test(name)?10:/腰/.test(name)?12:/肩|股/.test(name)?7:6;}
function kitBallFit(D,opt){const f=kitFitOf(opt),c=f.clearance,rs=D/2+c,m=f.mouth*D/2,h0=Math.sqrt(Math.max(0,rs*rs-m*m)),nr=f.neck*D/2;
  // 首が口の縁に当たる傾き: nr/cosθ + h0·tanθ = m（口の面での首の外縁）を二分法で解く
  let lo=0,hi=Math.PI/2-0.01;if(nr>=m)hi=0;else for(let i=0;i<60;i++){const t=(lo+hi)/2;if(nr/Math.cos(t)+h0*Math.tan(t)-m<0)lo=t;else hi=t;}
  return{D:round(D,3),mouth:round(2*m,3),mouthRatio:f.mouth,clearance:c,socket:round(2*rs,3),neck:round(2*nr,3),neckRatio:f.neck,wall:f.wall,slitW:f.slitW,slits:2,h0:round(h0,3),maxTilt_deg:round(lo*180/Math.PI,1),m,nr,rs};}
function kitJointSpec(j,q,opt,parts,byComp){
  opt=opt||{};const c=Number.isFinite(+opt.clearance)?+opt.clearance:q.clearance;const ch=byComp.get(j.childId),pa=byComp.get(j.parentId);
  let style=opt.style&&opt.style!=='auto'?opt.style:({revolute:'pin',cylindrical:'pin',screw:'pin',spherical:'ball',prismatic:'slide'}[j.type]||'peg');
  const base={joint:j.name,type:j.type,style,parent:pa?pa.label+' '+pa.name:null,child:ch?ch.label+' '+ch.name:null,point:j.p.map(x=>round(x*q.scale,3)),axis:j.d.map(x=>round(x,4)),clearance:c};
  if(style==='pin'||style==='hinge'){const d=Number.isFinite(+opt.pinDia)?Math.max(2,+opt.pinDia):kitPinDefault(j,ch,q);const L=Number.isFinite(+opt.pinLen)?+opt.pinLen:round(d*1.5,2);
    return{...base,pin:{dia:d,length:L,snapLip:round(Math.min(0.3,c*1.5),3),pinPart:!!opt.pinPart},hole:{dia:round(d+2*c,4),depth:round(L+c,3)},gap:{radial:c,face:c},
      stopper:{min_deg:j.min,max_deg:j.max,note:'子の側の突起が親の側の壁に、角度 '+j.min+'° と '+j.max+'° で当たる'}};}

  if(style==='ball'){let B=Number.isFinite(+opt.ballDia)?Math.max(3,+opt.ballDia):Math.max(4,round(kitPinDefault(j,ch,q)*1.6,1));
    // 受けは親に掘るので、ボールは親の、軸に垂直な方向の一番薄い所（縮尺後）から肉（壁×2＋隙間×2）を引いた大きさまで（第23波: 腰前屈のボールが Ø35 になり、腰が殻だけになった）
    if(!Number.isFinite(+opt.ballDia)&&pa&&pa.bb){const sz=pa.bb.getSize(new THREE.Vector3()),dv=new THREE.Vector3().fromArray(j.d).normalize(),w=[sz.x,sz.y,sz.z].filter((v,k)=>Math.abs(dv.getComponent(k))<0.7),pm=(w.length?Math.min(...w):Math.min(sz.x,sz.y,sz.z))*q.scale,wl=Number.isFinite(+opt.wall)?+opt.wall:Math.max(q.minWall,1.2),cap=round(pm-2*(wl+c),1);if(cap>=4&&B>cap)B=cap;}
    // 傾きの上限 tilt（既定 15°）から口の大きさを決める: 首（Ø0.7×球）が傾いて口の縁に当たらない口の半径 m を、m = 首の半径/cosθ + 沈み(k)×tanθ + 隙間 で解く（k = √(受けの半径² − m²)）
    if(kitFitOn(opt)){ // 規格（第24波）: 場所ごとの上限と、親の肉（壁＋隙間）から D を決める
      const f=kitFitOf(opt);let D=Number.isFinite(+opt.ballDia)?+opt.ballDia:kitFitCap(j.name);
      if(!Number.isFinite(+opt.ballDia)&&pa&&pa.bb){const sz=pa.bb.getSize(new THREE.Vector3()),dv=new THREE.Vector3().fromArray(j.d).normalize(),w=[sz.x,sz.y,sz.z].filter((v,k)=>Math.abs(dv.getComponent(k))<0.7),pm=(w.length?Math.min(...w):Math.min(sz.x,sz.y,sz.z))*q.scale,cap=round(pm-2*(f.wall+f.clearance),1);if(cap>=5&&D>cap)D=cap;}
      const F=kitBallFit(D,opt);
      return{...base,fit:true,clearance:F.clearance,ball:{dia:F.D,neck:F.neck},socket:{inner:F.socket,mouth:F.mouth,wall:F.wall,slits:2,slitW:F.slitW,tilt_deg:F.maxTilt_deg,squeeze:F.mouthRatio},gap:{radial:F.clearance},
        note:'規格のボール Ø'+F.D+'・口 Ø'+F.mouth+'（0.86 D）・首 Ø'+F.neck+'・隙間 '+F.clearance+'・首が口に当たるまで ±'+F.maxTilt_deg+'°'};}
    const tilt=Number.isFinite(+opt.tilt)?Math.max(0,Math.min(40,+opt.tilt)):Math.max(15,Math.min(40,Math.max(Math.abs(+j.min||0),Math.abs(+j.max||0)))) /* 既定は関節の可動域（15〜40°）。首が可動域いっぱいで口に当たらない口にする */,rs=B/2+c,t=tilt*Math.PI/180;let nr=0.35*B,m=nr+c;
    m=kitMouthR(nr,rs,t,c);
    if(m>0.95*B/2){m=0.95*B/2;const k=Math.sqrt(Math.max(0,rs*rs-m*m));nr=Math.max(0.2*B,(m-c-k*Math.tan(t))*Math.cos(t));} // 口を広げられない（ボールが抜ける）ときは、首を細くして傾けられるようにする（首は球の 0.4 倍まで）
    return{...base,ball:{dia:B,neck:round(2*nr,3)},socket:{inner:round(B+2*c,4),mouth:round(2*m,3),wall:Number.isFinite(+opt.wall)?+opt.wall:Math.max(q.minWall,1.2),slits:2,tilt_deg:tilt,squeeze:round(2*m/B,3)},gap:{radial:c},
      note:'口 Ø'+round(2*m,2)+' < 球 Ø'+B+'。首 Ø'+round(2*nr,2)+' で ±'+tilt+'° まで傾けられる。はめるときは受けのスリットが開いて、球が口を通る（口/球 = '+round(2*m/B,2)+'）'};}
  if(style==='slide'){const w=Number.isFinite(+opt.pinDia)?Math.max(2,+opt.pinDia):kitPinDefault(j,ch,q);
    return{...base,rail:{width:w,height:round(w*0.6,2)},groove:{width:round(w+2*c,4),depth:round(w*0.6+c,3)},gap:{side:c},stopper:{min_mm:round(j.min*q.scale,3),max_mm:round(j.max*q.scale,3)}};}
  const d=Number.isFinite(+opt.pinDia)?Math.max(2,+opt.pinDia):kitPinDefault(j,ch,q);
  return{...base,style:'peg',peg:{dia:d,length:round(d,2)},hole:{dia:round(d+2*c,4)},merge:opt.merge===true};}
const kitBoxCache=new WeakMap(); // 体の箱（姿勢の行列が変わったら作り直す）
function kitBodyBox(b){let e=kitBoxCache.get(b);if(!e||e.m!==b.mesh.matrixWorld.elements.join()){e={m:b.mesh.matrixWorld.elements.join(),bb:new THREE.Box3().setFromObject(b.mesh)};kitBoxCache.set(b,e);}return e.bb;}
// 重い計算の覚え（形 occtShape ごと）: 体積・最小肉厚・2つの形の交差体積。形が変われば occtShape が別の物になるので古い値は使われない
const kitMemo={vol:new WeakMap(),wall:new WeakMap(),pair:new WeakMap()};
const kitVolOf=b=>{const k=b.occtShape;if(!k){try{return massProps(b).volume;}catch(_){return 0;}}let v=kitMemo.vol.get(k);if(v===undefined){try{v=massProps(b).volume;}catch(_){v=0;}kitMemo.vol.set(k,v);}return v;};
const kitWallOf=b=>{const k=b.occtShape;if(!k)return kitMinWall(b);let v=kitMemo.wall.get(k);if(v===undefined){v=kitMinWall(b);kitMemo.wall.set(k,v);}return v;};
const kitPairVol=(x,y)=>{let m=kitMemo.pair.get(x.occtShape);if(!m){m=new WeakMap();kitMemo.pair.set(x.occtShape,m);}let v=m.get(y.occtShape);if(v===undefined){try{v=commonVolume(x,y).volume;}catch(_){v=0;}m.set(y.occtShape,v);}return v;};

// ---- 重なりの粗い判定（第15波・続き）: 三角形メッシュの「内側か」を格子の点で調べる。B-rep の引き算の前に「確実に重ならない」組を落とす --------------
// 体のメッシュ（設計の姿勢。mesh.geometry の座標）を、YZ の升目に三角形を振り分けて持つ。点 P が内側かは +X 向きの光線が面を何回横切るか（奇数=内側）
const kitMeshMemo=new WeakMap();
function kitMeshOf(b){const key=b.occtShape||b.mesh.geometry;let M=kitMeshMemo.get(key);if(M)return M;
  const g=b.mesh.geometry,pos=g.getAttribute('position'),idx=g.index,n=idx?idx.count/3:pos.count/3,T=new Float32Array(n*9);
  for(let t=0;t<n;t++)for(let k=0;k<3;k++){const i=idx?idx.getX(t*3+k):t*3+k;T[t*9+k*3]=pos.getX(i);T[t*9+k*3+1]=pos.getY(i);T[t*9+k*3+2]=pos.getZ(i);}
  const bb=new THREE.Box3();for(let i=0;i<T.length;i+=3)bb.expandByPoint(new THREE.Vector3(T[i],T[i+1],T[i+2]));const G=24,sy=(bb.max.y-bb.min.y)/G||1,sz=(bb.max.z-bb.min.z)/G||1,cells=Array.from({length:G*G},()=>[]);
  for(let t=0;t<n;t++){const ys=[T[t*9+1],T[t*9+4],T[t*9+7]],zs=[T[t*9+2],T[t*9+5],T[t*9+8]];
    const y0=Math.max(0,Math.floor((Math.min(...ys)-bb.min.y)/sy)),y1=Math.min(G-1,Math.floor((Math.max(...ys)-bb.min.y)/sy)),z0=Math.max(0,Math.floor((Math.min(...zs)-bb.min.z)/sz)),z1=Math.min(G-1,Math.floor((Math.max(...zs)-bb.min.z)/sz));
    for(let a=y0;a<=y1;a++)for(let c=z0;c<=z1;c++)cells[a*G+c].push(t);}
  M={T,bb,G,sy,sz,cells,tris:n};kitMeshMemo.set(key,M);return M;}
function kitInside(M,x,y,z){if(x<M.bb.min.x||x>M.bb.max.x||y<M.bb.min.y||y>M.bb.max.y||z<M.bb.min.z||z>M.bb.max.z)return false;
  const a=Math.min(M.G-1,Math.floor((y-M.bb.min.y)/M.sy)),c=Math.min(M.G-1,Math.floor((z-M.bb.min.z)/M.sz)),T=M.T;let hit=0;
  for(const t of M.cells[a*M.G+c]){const o=t*9,ay=T[o+1],az=T[o+2],by=T[o+4],bz=T[o+5],cy=T[o+7],cz=T[o+8];
    const d=(by-ay)*(cz-az)-(bz-az)*(cy-ay);if(Math.abs(d)<1e-12)continue;const u=((y-ay)*(cz-az)-(z-az)*(cy-ay))/d,v=((by-ay)*(z-az)-(bz-az)*(y-ay))/d;if(u<0||v<0||u+v>1)continue;
    const px=T[o]+u*(T[o+3]-T[o])+v*(T[o+6]-T[o]);if(px>x)hit++;}
  return(hit&1)===1;}
// 2つの体（Ma/Mb: 姿勢の行列。省略=設計の姿勢）の箱の重なりの中に n×n×n の点（升目の真ん中から少しずらす）を置き、両方の内側に入る点から体積を見積もる
function kitMeshOverlap(xa,xb,Ma,Mb,n){n=n||14;const A=kitMeshOf(xa),B=kitMeshOf(xb);
  const ba=A.bb.clone(),bbx=B.bb.clone();if(Ma)ba.applyMatrix4(Ma);if(Mb)bbx.applyMatrix4(Mb);const O=ba.intersect(bbx);if(O.isEmpty())return{vol:0,hits:0,box:0};
  const sz=O.getSize(new THREE.Vector3());const boxV=sz.x*sz.y*sz.z;if(Math.min(sz.x,sz.y,sz.z)<1e-4)return{vol:0,hits:0,box:boxV};
  const ia=Ma?Ma.clone().invert():null,ib=Mb?Mb.clone().invert():null,P=new THREE.Vector3(),Q=new THREE.Vector3();let hits=0;const j1=0.5137,j2=0.4711,j3=0.5293;
  for(let i=0;i<n;i++)for(let j=0;j<n;j++)for(let k=0;k<n;k++){P.set(O.min.x+sz.x*(i+j1)/n,O.min.y+sz.y*(j+j2)/n,O.min.z+sz.z*(k+j3)/n);
    Q.copy(P);if(ia)Q.applyMatrix4(ia);if(!kitInside(A,Q.x,Q.y,Q.z))continue;Q.copy(P);if(ib)Q.applyMatrix4(ib);if(!kitInside(B,Q.x,Q.y,Q.z))continue;hits++;}
  return{vol:boxV*hits/(n*n*n),hits,box:boxV};}
function kitPlan(p){
  const tm={t0:performance.now()};const{parts,byBody}=kitParts();if(!parts.length)throw new Error('体がまだ無い');const q=kitScale(p,parts);const issues=[];
  const byComp=new Map(parts.filter(pt=>pt.compId).map(pt=>[pt.compId,pt]));
  const plate=q.plate.slice().sort((a,b)=>a-b);
  for(const pt of parts){const sz=pt.bb.getSize(new THREE.Vector3()).multiplyScalar(q.scale);pt.size=[sz.x,sz.y,sz.z].map(v=>round(v,3));
    let vol=0;for(const b of pt.bodies)vol+=kitVolOf(b);pt.volume=round(vol*Math.pow(q.scale,3),3);
    let mw=null;for(const b of pt.bodies){const w=kitWallOf(b);if(w!==null&&(mw===null||w<mw))mw=w;}pt.minWall=mw===null?null:round(mw*q.scale,4);
    if(pt.minWall!==null&&pt.minWall<q.minWall-1e-9)issues.push({kind:'thin',part:pt.label,name:pt.name,value:pt.minWall,limit:q.minWall,message:pt.label+'「'+pt.name+'」の肉が薄い（'+pt.minWall+' mm < '+q.minWall+' mm）'});
    if(pt.minWall!==null&&pt.minWall<q.minFeature-1e-9)issues.push({kind:'feature',part:pt.label,name:pt.name,value:pt.minWall,limit:q.minFeature,message:pt.label+'に細すぎる所がある（'+pt.minWall+' mm < '+q.minFeature+' mm）'});
    const s=sz.toArray().sort((a,b)=>a-b);if(s.some((v,k)=>v>plate[k]+1e-9))issues.push({kind:'plate',part:pt.label,name:pt.name,size:pt.size,message:pt.label+'がプレート（'+q.plate.join('×')+'）に載らない'});
    const col=pt.bodies.map(b=>bodyColors[b.colorIdx]).find(Boolean);pt.color=col||null;pt.joints=0;}
  const jinfo=[],linked=new Set();
  for(const j of assemblyJoints){const pa=byComp.get(j.parentId),ch=byComp.get(j.childId);if(pa)pa.joints++;if(ch)ch.joints++;if(pa&&ch)linked.add(pa.key+'|'+ch.key).add(ch.key+'|'+pa.key);
    const P=new THREE.Vector3().fromArray(j.p),near=pt=>pt&&pt.bb.clone().expandByScalar(1).containsPoint(P);
    const ok=j.type==='prismatic'?{parent:!!pa,child:!!ch}:{parent:near(pa),child:near(ch)}; // 直動の p は回る中心ではないので、届くかは見ない
    if(!ok.parent||!ok.child)issues.push({kind:'joint_gap',joint:j.name,message:'関節「'+j.name+'」の点が'+(!ok.parent?'親（'+(pa?pa.name:'?')+'）':'')+(!ok.parent&&!ok.child?'と':'')+(!ok.child?'子（'+(ch?ch.name:'?')+'）':'')+'の部品に届いていない（つなぐ所が無い）'});
    jinfo.push({name:j.name,type:j.type,parent:pa?pa.label:null,child:ch?ch.label:null,point:j.p.map(x=>round(x*q.scale,3)),axis:j.d.map(x=>round(x,4)),min:j.min,max:j.max,reaches:ok});}
  // 関節でつながらない部品どうしの干渉（交差体積）
  // 時間の上限（timeLimit ms・既定 20000）: 重い模型（鉄の童 100体で約134秒）は、上限で打ち切って、調べた組の数を返す
  tm.parts=performance.now();const tl=Number.isFinite(+(p&&p.timeLimit))?Math.max(0,+p.timeLimit):20000,tI=performance.now();let pairsAll=0,pairsDone=0,cut=false;const pf=Number.isFinite(+(p&&p.preciseFaces))?Math.max(0,+p.preciseFaces):6000,usePrecise=p&&p.precise!==undefined?p.precise===true:parts.reduce((s,x)=>s+x.bodies.length,0)<=40,IS={boxPairs:0,coarseSkip:0,precise:0,estimated:0,undetermined:0,undeterminedPairs:[]};
  for(let a=0;a<parts.length;a++)for(let b=a+1;b<parts.length;b++){const A=parts[a],B=parts[b];if(linked.has(A.key+'|'+B.key))continue;if(!A.bb.intersectsBox(B.bb))continue;
    pairsAll++;pairsDone++;
    // 体ごと: 箱で絞る → メッシュの粗い判定（点が両方の内側に入らなければ重ならない）→ 重なるかもしれない組だけ B-rep の引き算。
    // 引き算は面の数の積が preciseFaces（既定 6000）を超える組では行わず、粗い見積もりの体積を estimated として返す。時間の上限を超えた組は undetermined で返す
    let v=0,est=false,und=false;for(const x of A.bodies)for(const y of B.bodies){if(!x.occtShape||!y.occtShape)continue;if(!kitBodyBox(x).intersectsBox(kitBodyBox(y)))continue;IS.boxPairs++;
      let cm=null;try{cm=kitMeshOverlap(x,y);}catch(_){}if(cm&&cm.hits===0){IS.coarseSkip++;continue;}
      const fp=(x.occtFaces||[]).length*(y.occtFaces||[]).length,memo=kitMemo.pair.get(x.occtShape)?.get(y.occtShape);
      if(memo!==undefined){v+=memo;IS.precise++;continue;}
      if(tl>0&&performance.now()-tI>tl){und=true;IS.undetermined++;continue;}
      if(cm&&(fp>pf||!usePrecise)){v+=cm.vol;est=true;IS.estimated++;continue;}
      v+=kitPairVol(x,y);IS.precise++;}
    if(und)IS.undeterminedPairs.push([A.label,B.label]);
    if(v>0.01)issues.push({kind:'interference',parts:[A.label,B.label],volume_mm3:round(v*Math.pow(q.scale,3),3),...(est?{estimated:true}:{}),...(und?{undetermined:true}:{}),message:A.label+'「'+A.name+'」と'+B.label+'「'+B.name+'」が重なっている（関節ではない）'+(est?'（粗い見積もりの体積）':'')});
    else if(und)issues.push({kind:'undetermined',parts:[A.label,B.label],message:A.label+'「'+A.name+'」と'+B.label+'「'+B.name+'」が重なるかは判定できなかった（時間切れ）'});}
  if(IS.undetermined)issues.push({kind:'timeout',checked:IS.precise+IS.coarseSkip+IS.estimated,total:IS.boxPairs,message:'重なりの精密な検査を時間の上限（'+tl+' ms）で打ち切った（判定できなかった体の組 '+IS.undetermined+'。timeLimit で延ばせる）'});
  if(parts.length>1)for(const pt of parts)if(!pt.joints)issues.push({kind:'floating',part:pt.label,name:pt.name,message:pt.label+'「'+pt.name+'」はどの関節にもつながっていない（浮いている）'});
  const all=new THREE.Box3();for(const pt of parts)all.union(pt.bb);const tsz=all.getSize(new THREE.Vector3()).multiplyScalar(q.scale);
  tm.end=performance.now();return{q,parts,byComp,issues,joints:jinfo,interference:{checked:pairsDone,total:pairsAll,cut:IS.undetermined>0,...IS,precisePairs:IS.precise,precise:usePrecise},timing:{parts_ms:round(tm.parts-tm.t0,1),interference_ms:round(tm.end-tm.parts,1)},size:[tsz.x,tsz.y,tsz.z].map(v=>round(v,3))};}
reg({id:'kit.plan',group:'kit',readonly:true,summary:'動くプラモデル（3Dプリントで組める可動モデル）にするための解析。成分ごとのパーツ表・関節・問題（薄い肉・細すぎる所・関節のつなぐ所が無い・関節でない重なり・浮いている部品・プレートに載らない）を返す。printer（プレート・ノズル・最小肉厚・隙間・縮尺）か targetHeight（全体の高さ mm）で縮尺を決める',
  params:{printer:'{plate:[220,220,250],nozzle:0.4,layer:0.2,minWall:1.2,minFeature:0.8,clearance:0.2,scale:1}',targetHeight:'全体の高さ mm（縮尺をこれから決める）',timeLimit:'重なりの検査の時間の上限 ms（既定 20000。0=無制限）',preciseFaces:'B-rep の引き算をする組の面の数の積の上限（既定 6000。超える組は粗い見積もり）',precise:'true=重なるかもしれない組は B-rep の引き算で測る（体が 40 以下なら既定 true。大きな模型は粗い見積もり estimated）'},example:{targetHeight:120},
  run(p){const t0=performance.now();const r=kitPlan(p);
    return{scale:round(r.q.scale,6),printer:{...r.q},size_mm:r.size,partCount:r.parts.length,jointCount:r.joints.length,
      parts:r.parts.map(pt=>({no:pt.no,label:pt.label,name:pt.name,size_mm:pt.size,volume_mm3:pt.volume,minWall_mm:pt.minWall,color:pt.color,joints:pt.joints,bodies:pt.bodies.length})),
      joints:r.joints,interferenceChecked:r.interference,timing:r.timing,issues:r.issues,ok:!r.issues.length,ms:round(performance.now()-t0,1)};}});
reg({id:'kit.joint',group:'kit',readonly:true,summary:'1つの関節を、プリントして動く接続部にするときの寸法（ピンと穴・ボールと受け・レールと溝・ペグ）。穴＝ピン径＋隙間×2、受けの口はボールより狭い、ストッパーは関節の範囲の端。style: auto|pin|ball|hinge|slide|peg',
  params:{joint:'関節の名前か番号',style:'auto|pin|ball|hinge|slide|peg',clearance:'隙間 mm（既定 0.2）',pinDia:'ピン径 mm（既定は関節まわりの肉から。最小 2）',pinLen:'ピンの長さ mm',ballDia:'ボール径 mm',tilt:'ボール関節の傾きの上限 °（既定 15。口の大きさがこれで決まる）',wall:'受けの肉厚 mm',pinPart:'true=ピンを別パーツにする',printer:'kit.plan と同じ',targetHeight:'kit.plan と同じ'},
  example:{joint:0,pinDia:3,clearance:0.2},
  run(p){const r=kitPlan(p);const sel=need(p,'joint');const j=typeof sel==='number'?assemblyJoints[sel]:assemblyJoints.find(x=>x.name===sel);if(!j)throw new Error('関節「'+sel+'」が無い。いまの関節: '+assemblyJoints.map(x=>x.name).join(', '));
    return kitJointSpec(j,r.q,p,r.parts,r.byComp);}});
// ---- kit.build apply:true（形を作る）と kit.verify（振って確かめる）第14波・続き -----------------------------
// 形は既存の命令（body.duplicate・sketch.create(frame)・extrude・revolve・body.boolean）で作るので、全部が履歴に載り、history.undo で戻る。
// 元の体は消さず隠すだけ（CK_KIT.state.hidden）。名前「部品NN」・成分への所属・隠す状態は、再計算のあとも CK_KIT.reapply で付け直す。
const KIT={state:{parts:[],hidden:[]}};
const kitRun=async(id,p)=>{const d=REG.get(id);if(!d)throw new Error('命令 '+id+' が無い');return await d.run(p||{});};
const kitByIdx=ci=>bodies.find(b=>b.colorIdx===ci)||null;
function kitFrame(P,D){const n=new THREE.Vector3().fromArray(D).normalize(),a=Math.abs(n.x)<0.9?new THREE.Vector3(1,0,0):new THREE.Vector3(0,1,0),u=a.sub(n.clone().multiplyScalar(a.dot(n))).normalize();return{n,u,P:new THREE.Vector3().fromArray(P)};}
async function kitCyl(P,D,r,from,len){ // 軸 D に沿って、P+D*from から長さ len の円柱（新しい体）。戻り値: その体
  const F=kitFrame(P,D),o=F.P.clone().addScaledVector(F.n,from);
  const sk=await kitRun('sketch.create',{frame:{origin:o.toArray(),n:F.n.toArray(),u:F.u.toArray()},shapes:[{type:'circle',cx:0,cy:0,r}]});
  await kitRun('extrude',{sketch:sk.sketchId,depth:len,mode:'new'});return bodies[bodies.length-1];}
async function kitBall(P,D,r){ // 中心 P・半径 r の球（新しい体）。OCCT なら球の原形（kitprim）、無ければスケッチの y 軸まわりの回転体
  if(typeof OCCT!=='undefined'&&OCCT&&projectKernel==='occt'){if(!runOp({type:'kitprim',prim:'sphere',c:new THREE.Vector3().fromArray(P).toArray(),r:+r,label:'球 Ø'+round(2*r,2)}))throw new Error('球を作れない');return bodies[bodies.length-1];}
  const F=kitFrame(P,D);const sk=await kitRun('sketch.create',{frame:{origin:F.P.toArray(),n:F.n.toArray(),u:F.u.toArray()},shapes:[{type:'arc',p1:[0,-r],p2:[r,0],p3:[0,r]}]});
  await kitRun('revolve',{sketch:sk.sketchId,deg:360});return bodies[bodies.length-1];}
async function kitCone(P,D,from,len,r1,r2){ // 軸 D に沿って P+D*from から長さ len の円すい台（半径 r1→r2）。OCCT の原形。無ければ太い方の円柱
  const n=new THREE.Vector3().fromArray(D).normalize(),o=new THREE.Vector3().fromArray(P).addScaledVector(n,from);
  if(typeof OCCT!=='undefined'&&OCCT&&projectKernel==='occt'&&runOp({type:'kitprim',prim:'cone',c:o.toArray(),d:n.toArray(),r1:+r1,r2:+r2,h:+len,label:'口'}))return bodies[bodies.length-1];
  return kitCyl(P,D,Math.max(r1,r2),from,len);}
async function kitPoly(P,D,from,len,pts){ // 軸 D に垂直な面の多角形（面の上の x=u・y=v。v=D×u）を、P+D*from から長さ len 押し出す
  const F=kitFrame(P,D),o=F.P.clone().addScaledVector(F.n,from);
  const sk=await kitRun('sketch.create',{frame:{origin:o.toArray(),n:F.n.toArray(),u:F.u.toArray()},shapes:[{type:'poly',closed:true,pts}]});
  await kitRun('extrude',{sketch:sk.sketchId,depth:len,mode:'new'});return bodies[bodies.length-1];}
async function kitSlab(P,n,u,w,h,t){ // P を通り法線 n の薄い板（幅 w・高さ h・厚み t）。スリット用
  const sk=await kitRun('sketch.create',{frame:{origin:new THREE.Vector3().fromArray(P).addScaledVector(new THREE.Vector3().fromArray(n).normalize(),-t/2).toArray(),n,u},shapes:[{type:'rect',x:0,y:-w/2,w:h,h:w}]});
  await kitRun('extrude',{sketch:sk.sketchId,depth:t,mode:'new'});return bodies[bodies.length-1];}
function kitStopSpec(j,s){ // ストッパー: 子の突起（ペグ）が、親の弧の溝の中を動き、範囲の端で溝の端に当たる
  if(!(j.type==='revolute'||j.type==='cylindrical'))return null;if(!(j.max-j.min<350))return null;const c=s.clearance,d=s.pin.dia,hd=s.hole.dia;
  const w=Math.max(1.6,round(d*0.6,2)),R=round(hd/2+0.8+w/2+c,3),hp=round(Math.min(s.pin.length*0.6,2.5),3),a0=Math.asin(Math.min(0.99,(w/2+c)/R))*180/Math.PI;
  return{radius:R,width:w,depth:hp,slotDeg:[round(j.min-a0,3),round(j.max+a0,3)],touchDeg:[j.min,j.max],note:'子の突起（Ø'+w+'・高さ'+hp+'）が親の弧の溝の端に、'+j.min+'° と '+j.max+'° で隙間 '+c+' mm まで近づいて止まる'};}
async function kitBool(op,a,b){await kitRun('body.boolean',{op,bodies:[idxOf(a),idxOf(b)]});return bodies.find(x=>x.colorIdx===a.colorIdx)||bodies[bodies.length-1];}
function kitReapply(){ // 再計算のあと: 部品の体があるときだけ、名前・成分・隠す状態を付け直す
  const S=KIT.state;const live=S.parts.filter(pt=>kitByIdx(pt.colorIdx));
  if(S.parts.length&&!live.length){S.parts=[];S.hidden=[];delete S.scale;}
  {const hid=new Set(S.hidden);for(const b of bodies)if(b.kitHidden&&!hid.has(b.colorIdx)){delete b.kitHidden;b.mesh.visible=!b.robotHidden;}} // 部品を消した（undo）あとは、隠していた元の体を戻す
  if(!live.length)return;
  for(const pt of live){const b=kitByIdx(pt.colorIdx);b.name=pt.label;b.kitPart=pt.label;const c=pt.compId&&componentById(pt.compId);if(c&&!c.idxs.includes(pt.colorIdx))c.idxs.push(pt.colorIdx);}
  for(const ci of S.hidden){const b=kitByIdx(ci);if(b){b.mesh.visible=false;b.kitHidden=true;}}}
window.CK_KIT={state:KIT.state,reapply:kitReapply,reset(){KIT.state.parts=[];KIT.state.hidden=[];delete KIT.state.scale;}};
async function kitApply(p,r,specs){ // 1オペごとの画面の作り直し（履歴の一覧・塗り直し）を止めて速くし、最後に1回だけ作り直す
  const b0=BULKGEN,d0=DEFER_CAD_DETAILS;BULKGEN=true;DEFER_CAD_DETAILS=true; /* 途中の体の稜線・面の解析を後回し（作り終えた部品だけ最後に解析） */
  try{const res=await kitApplyInner(p,r,specs);DEFER_CAD_DETAILS=d0;for(const pt of KIT.state.parts){const b=kitByIdx(pt.colorIdx);if(b&&b._cadDetailsDeferred)try{ensureBodyCadDetails(b);}catch(_){}}return res;}finally{BULKGEN=b0;DEFER_CAD_DETAILS=d0;if(!b0){try{refreshHistory();refreshBodySource();}catch(_){}try{window.CK_PAINT&&window.CK_PAINT.refreshAll();}catch(_){}try{historyHLBodies=[];refreshBodyEmissive();}catch(_){} /* 最後に作った体の履歴の印（#9a7420）を残さない（つま先だけ橙に見えた 2026-12-19） */}}}
async function kitApplyInner(p,r,specs){
  // 縮尺 sc≠1: 複製して1つにした体を原点まわりに sc 倍してから、関節の点も sc 倍した所に、縮尺後の mm の寸法（kitJointSpec の値）で形を作る。隙間 0.2 は 0.2 のまま
  const sc=r.q.scale,scaled=Math.abs(sc-1)>1e-9,JP=j=>scaled?j.p.map(v=>v*sc):j.p;
  if(KIT.state.parts.some(pt=>kitByIdx(pt.colorIdx)))throw new Error('もう部品を作ってある（history.undo で戻してから作り直す）');
  const ops0=ops.length,made=new Map(),hidden=[],skStart=sketches.length,kitIssues=[],prog=[],status=[],tA=performance.now(),only=Array.isArray(p.joints)?new Set(p.joints.map(String)):null;
  const tick=(what,t0)=>{const e={what,ms:Math.round(performance.now()-t0),total_ms:Math.round(performance.now()-tA)};prog.push(e);window.__kitBuildProgress=e;}; // 進み（画面や検査から読む）
  // 1) パーツごとに元の体を複製して1つに合体（元の体は隠す）
  // 肩・股の玉1の中にすっぽり入る小さな体（腰のバネの薄い円板など）は、皿でまるごと消えるので部品に入れない（入れると、皿を2回引いたときにブーリアンが失敗した。第22波）
  const headSph=p.swallowInHead!==true?[]:Object.values((KIT_POSE.made&&KIT_POSE.made.beads)||{}).filter(bi=>bi&&bi.v===2&&bi.head).map(bi=>({c:new THREE.Vector3().fromArray(bi.cc),r:bi.rc+0.2/sc}));
  const insideHead=b=>{if(!headSph.length||!b.mesh)return false;let T;try{T=kitMeshOf(b).T;}catch(_){return false;}return headSph.some(h=>{for(let i=0;i<T.length;i+=3){if(Math.hypot(T[i]-h.c.x,T[i+1]-h.c.y,T[i+2]-h.c.z)>=h.r)return false;}return true;});};
  const swallowed=[];window.__kitSwallowed=swallowed;
  // 肩・股の皿は、部品を合体する前に、複製した元の体（1つずつの単純な形）から引く。合体した後に左右の皿を順に引くと、2つ目のブーリアンが失敗したため（第22波）。玉の側（子の部品）の体は引かない
  const earlyDish=[],earlyHit=[];if(p.earlyDish===true){for(const j of assemblyJoints){if(!(KIT_POSE.made&&KIT_POSE.made.beads&&KIT_POSE.made.beads[j.id]))continue;const bi=KIT_POSE.made.beads[j.id];if(!bi||bi.v!==2||!bi.head)continue;const ch=r.byComp.get(j.childId);if(!ch)continue;const c0=Number.isFinite(+p.clearance)?+p.clearance:r.q.clearance;
    earlyDish.push({id:j.id,name:j.name,ex:ch.key,sph:[[bi.cc,bi.rc+c0/sc]].concat(bi.c2?[[bi.c2,bi.r2+c0/sc]]:[])});}}
  const earlyIds=new Set(earlyDish.map(e=>e.id));
  // 皿の球（玉の中心・半径 R+c）にほぼ全部（swallowThreshold、既定 90%）入る元の体は、玉に覆われて見えない飾りなので部品に入れない（複製もしない）。股の玉の中の腰のバネの薄い円板は、皿で引くと空に近くなりブーリアンが失敗した（第22波）
  const swTh=Number.isFinite(+p.swallowThreshold)?+p.swallowThreshold:0.9,swSph=[],kitSwallowed=[],swallowedParts=[];
  if(swTh>0)for(const j of assemblyJoints){const bi=KIT_POSE.made&&KIT_POSE.made.beads&&KIT_POSE.made.beads[j.id];if(!bi||bi.v!==2||!(bi.head||bi.tail))continue;const own=r.byComp.get(bi.head?j.childId:j.parentId);const c0=Number.isFinite(+p.clearance)?+p.clearance:r.q.clearance;
    swSph.push({name:j.name,ex:own&&own.key,c:new THREE.Vector3().fromArray(bi.cc),r:bi.rc+c0/sc});}
  const swFrac=(b,e)=>{const g=b.mesh&&b.mesh.geometry;if(!g)return 0;const pos=g.getAttribute('position');if(!pos||!pos.count)return 0;b.mesh.updateMatrixWorld(true);const M=b.mesh.matrixWorld,v=new THREE.Vector3();let n=0,k=0;const st=Math.max(1,Math.floor(pos.count/400));for(let i=0;i<pos.count;i+=st){v.fromBufferAttribute(pos,i).applyMatrix4(M);n++;if(v.distanceTo(e.c)<e.r)k++;}return n?k/n:0;};
  for(const pt of r.parts){let acc=null;const ins=pt.bodies.map(b=>pt.bodies.length>1&&insideHead(b));const keepAny=ins.some(x=>!x);
    const inSph=b=>{if(!earlyDish.length||pt.bodies.length<2||!b.mesh)return false;const bb=new THREE.Box3().setFromObject(b.mesh);const P=[];for(const x of [bb.min.x,bb.max.x])for(const y of [bb.min.y,bb.max.y])for(const z of [bb.min.z,bb.max.z])P.push([x,y,z]);
      return earlyDish.some(e=>e.ex!==pt.key&&e.sph.some(([cc,rr])=>{const ctr=bb.getCenter(new THREE.Vector3()),sz=bb.getSize(new THREE.Vector3());const thin=Math.min(sz.x,sz.y,sz.z)<0.25*Math.max(sz.x,sz.y,sz.z);if(thin){/* 薄い円板: 外接円で判定 */const rad=Math.max(sz.x,sz.y,sz.z)/2,h=Math.min(sz.x,sz.y,sz.z)/2;return Math.hypot(ctr.x-cc[0],ctr.y-cc[1],ctr.z-cc[2])+Math.hypot(rad,h)<rr;}return P.every(q=>Math.hypot(q[0]-cc[0],q[1]-cc[1],q[2]-cc[2])<rr);}));};
    let sw2=pt.bodies.map(b=>{if(inSph(b))return true;if(!swSph.length||pt.bodies.length<2)return false;for(const e of swSph){if(e.ex===pt.key)continue;const fr=swFrac(b,e);if(fr>=swTh){kitSwallowed.push({body:b.name,part:pt.name,joint:e.name,inside:round(fr,3)});return true;}}return false;});const allSw=sw2.length>1&&sw2.every(x=>x)&&kitSwallowed.some(k=>k.part===pt.name);if(sw2.every(x=>x)&&!allSw)sw2=sw2.map(()=>false);
    for(const[bi0,b]of pt.bodies.entries()){if(keepAny&&ins[bi0]){hidden.push(b.colorIdx);swallowed.push(b.name);continue;}
      if(sw2[bi0]){hidden.push(b.colorIdx);earlyHit.push(pt.name+'/'+b.name+' は皿の中にすっぽり入るので部品から外した');continue;}/* 皿の球の中にすっぽり入る体（腰のバネの薄い円板）は、引くと空になってブーリアンが失敗する。部品に入れない */
      const mv=(KIT_POSE.made&&KIT_POSE.made.beadMoves&&KIT_POSE.made.beadMoves[b.colorIdx])||[0,0,0];await kitRun('body.duplicate',{body:idxOf(bodies.find(x=>x.colorIdx===b.colorIdx)||b),dx:mv[0],dy:mv[1],dz:mv[2]});let nb=bodies[bodies.length-1];hidden.push(b.colorIdx);
      if(earlyDish.length){const bb=new THREE.Box3().setFromObject(nb.mesh);for(const e of earlyDish){if(e.ex===pt.key)continue;for(const[cc,rr]of e.sph){const sb=new THREE.Box3().setFromCenterAndSize(new THREE.Vector3().fromArray(cc),new THREE.Vector3(1,1,1).multiplyScalar(2*rr));if(!bb.intersectsBox(sb))continue;const d=await kitBall(cc,[0,0,1],rr);try{const r2=await kitBool('subtract',nb,d);if(r2)nb=r2;earlyHit.push(pt.name+'/'+b.name+'←'+e.name);}catch(err){let inside=false;try{const T=kitMeshOf(nb).T;inside=true;for(let i=0;i<T.length;i+=3){if(Math.hypot(T[i]-cc[0],T[i+1]-cc[1],T[i+2]-cc[2])>=rr){inside=false;break;}}}catch(_){}
          {const sz=new THREE.Box3().setFromObject(b.mesh).getSize(new THREE.Vector3());const thin=Math.min(sz.x,sz.y,sz.z)<0.25*Math.max(sz.x,sz.y,sz.z);
           if(thin){for(const x of [nb,d]){const xb=x&&bodies.find(y=>y.colorIdx===x.colorIdx);if(xb){hidden.push(xb.colorIdx);if(xb.mesh)xb.mesh.visible=false;}}nb=null;earlyHit.push(pt.name+'/'+b.name+' は薄い板で皿にほぼ全部入るので部品から外した');break;} /* 腰のバネの薄い円板: 皿で引くと空に近くなりブーリアンが失敗する */
           kitIssues.push({kind:'bead_dish_failed',joint:e.name,part:pt.name,message:'「'+e.name+'」の皿を元の体 '+b.name+'（'+pt.name+'）から引けなかった'});}}}if(!nb)break;}}
      if(!nb)continue;if(acc)acc=bodies.find(x=>x.colorIdx===acc.colorIdx)||acc;nb=bodies.find(x=>x.colorIdx===nb.colorIdx)||nb;acc=acc?await kitBool('union',acc,nb):nb;}
    if(!acc){swallowedParts.push(pt.name);continue;} /* 部品の体がぜんぶ玉の中に隠れる飾り（重心左右＝腰のバネ8枚）なら、その部品は作らない */
    if(scaled){await kitRun('body.scale',{body:idxOf(acc),s:sc,pivot:[0,0,0]});acc=bodies.find(x=>x.colorIdx===acc.colorIdx)||acc;}
    made.set(pt.key,{pt,body:acc});}
  const get=key=>(made.get(key)||{}).body,set=(key,b)=>{const m=made.get(key);if(m)m.body=b;};
  const extra=[];
  // 2) 関節ごとの形（ピンは子へ足し、穴は親から引く。ボールは子へ・受けは親から）
  tick('部品を1つにする（'+r.parts.length+' 部品）',tA);
  // 作る順: 数珠の球どうしを先に、ほかの関節（手首・足首の受けなど）を後に。同じ球に受けが2つ重なると、後から作る数珠の引き算が失敗したため
  const isBead=j=>!!(KIT_POSE.made&&KIT_POSE.made.beads&&KIT_POSE.made.beads[j.id]);const rk=j=>{const bi=isBead(j)&&KIT_POSE.made.beads[j.id];return bi?((bi.head||bi.tail)?2:0):1;};const order=assemblyJoints.map((j,i)=>i).sort((a,b)=>rk(assemblyJoints[a])-rk(assemblyJoints[b])||(p.headOrder==='rev'&&rk(assemblyJoints[a])===2?b-a:a-b)); // 肩・股→第1球（head）は最後に作る: 肩の部品に後から足すストッパーの突起が第1球の中へ入り、皿の後に重なりが残ったため（第21波）
  // 肩・股→玉1（head）の皿は、全部の head の関節の分を部品ごとに1つの体にまとめて、1回で引く。右股の皿を先に引いた「重心左右」から左股の皿を引くとブーリアンが失敗したため（順番を入れ替えると右が失敗する＝先に引いた形が原因。第22波）
  const headPre=new Set(earlyIds),headPreFail=[];window.__kitEarly=earlyHit;
  if(p.headPre===true){const per=new Map();
    for(const i of order){const j=assemblyJoints[i],s0=specs[i];if(!isBead(j)||!s0||s0.style!=='ball')continue;const bi=KIT_POSE.made.beads[j.id];if(!bi||bi.v!==2||!bi.head)continue;const ch=r.byComp.get(j.childId);if(!ch||(only&&!only.has(j.name)))continue;
      const c=s0.clearance,jp=JP(j),rC=bi.rc*sc,sph=[[jp,rC+c]];if(bi.c2)sph.push([bi.c2.map(v=>v*sc),bi.r2*sc+c]);
      for(const[key,m0]of made){if(key===ch.key||!m0.body||!m0.body.mesh)continue;const bb=new THREE.Box3().setFromObject(m0.body.mesh);for(const[cc,rr]of sph){const sb=new THREE.Box3().setFromCenterAndSize(new THREE.Vector3().fromArray(cc),new THREE.Vector3(1,1,1).multiplyScalar(2*rr));if(bb.intersectsBox(sb)){if(!per.has(key))per.set(key,[]);per.get(key).push([cc,rr]);}}}
      headPre.add(j.id);}
    for(const[key,list]of per){let done=false;for(const dr of [0,0.11,0.29,0.53]){if(done)break;try{for(const[cc,rr]of list){const b=await kitBall(cc,[0,0,1],rr+dr);set(key,await kitBool('subtract',get(key),b));}done=true;}catch(e){}}if(!done){headPreFail.push(String((made.get(key)&&made.get(key).pt&&made.get(key).pt.name)||key));}}
    for(const nm of headPreFail)kitIssues.push({kind:'bead_dish_failed',part:nm,message:'肩・股の皿を部品 '+nm+' から引けなかった（重なりが残る）'});}
  for(const i of order){const j=assemblyJoints[i],s=specs[i];const pa=r.byComp.get(j.parentId),ch=r.byComp.get(j.childId);if(!pa||!ch)continue;
    if(!made.has(pa.key)||!made.has(ch.key)){const bi0=isBead(j)&&KIT_POSE.made.beads[j.id];if(!(bi0&&bi0.v===2&&bi0.head&&made.has(ch.key))){status.push({joint:j.name,type:j.type,style:s&&s.style,made:false,skipped:true,reason:'親か子の部品は、玉の中に隠れる飾りだけなので部品にしなかった（'+swallowedParts.join('・')+'）',range:[j.min,j.max]});continue;}}
    if(only&&!only.has(j.name))continue;
    if(p.timeLimit>0&&performance.now()-tA>+p.timeLimit){status.push({joint:j.name,type:j.type,style:s.style,made:false,reason:'時間の上限（timeLimit '+p.timeLimit+' ms）で作らなかった'});continue;}
    const tJ=performance.now(),nIss=kitIssues.length;try{
    const c=s.clearance,jp=JP(j);
    if(s.style==='pin'||s.style==='hinge'||s.style==='peg'){const d=(s.pin||s.peg).dia,L=(s.pin||s.peg).length,hd=s.hole.dia;
      const hole=await kitCyl(jp,j.d,hd/2,-(L+c),L+c);set(pa.key,await kitBool('subtract',get(pa.key),hole));
      if(s.pin&&s.pin.pinPart){const hole2=await kitCyl(jp,j.d,hd/2,0,L+c);set(ch.key,await kitBool('subtract',get(ch.key),hole2));
        const pin=await kitCyl(jp,j.d,d/2,-L,2*L);extra.push({label:null,body:pin,joint:j.name,kind:'ピン'});}
      else{const pin=await kitCyl(jp,j.d,d/2,-L,L);set(ch.key,await kitBool('union',get(ch.key),pin));}
      const st=s.pin&&p.stopper!==false?kitStopSpec(j,s):null;
      if(st){s.stopperShape=st;const ri=st.radius-st.width/2-c,ro=st.radius+st.width/2+c,a1=st.slotDeg[0]*Math.PI/180,a2=st.slotDeg[1]*Math.PI/180,n=Math.max(4,Math.ceil((a2-a1)/(5*Math.PI/180))),pts=[];
        for(let k=0;k<=n;k++){const a=a1+(a2-a1)*k/n;pts.push([ro*Math.cos(a),ro*Math.sin(a)]);}for(let k=n;k>=0;k--){const a=a1+(a2-a1)*k/n;pts.push([ri*Math.cos(a),ri*Math.sin(a)]);}
        const slot=await kitPoly(jp,j.d,-(st.depth+c),st.depth+c,pts);set(pa.key,await kitBool('subtract',get(pa.key),slot));
        const F=kitFrame(jp,j.d),pc=F.P.clone().addScaledVector(F.u,st.radius);const peg=await kitCyl(pc.toArray(),j.d,st.width/2,-st.depth,st.depth);set(ch.key,await kitBool('union',get(ch.key),peg));}}
    else if(s.style==='ball'&&KIT_POSE.made&&KIT_POSE.made.beads&&KIT_POSE.made.beads[j.id]&&KIT_POSE.made.beads[j.id].v===2){ // 数珠（第20波）: 親の玉 P から首とボールが生え、子の玉 C（回る点 = C の中心）の中の受けで包む
      const bi=KIT_POSE.made.beads[j.id],FL=!!bi.tail,SO=FL?pa:ch,BA=FL?ch:pa,rP=Math.min(bi.rp,30)*sc,rC=bi.rc*sc,pc=new THREE.Vector3().fromArray(bi.pc.map(v=>v*sc)),J0=new THREE.Vector3().fromArray(jp),dist=pc.distanceTo(J0),D=pc.clone().sub(J0).normalize().toArray(),w=Math.max(r.q.minWall,Number.isFinite(+p.wall)?+p.wall:1.2);
      const FITB=kitFitOn(p)?(()=>{const f=kitFitOf(p);let D=Number.isFinite(+p.ballDia)?+p.ballDia:kitFitCap(j.name);const cap=2*(rC-f.wall-f.clearance);if(!Number.isFinite(+p.ballDia)&&D>cap)D=cap;return kitBallFit(Math.max(2,D),p);})():null;
      const rb=FITB?FITB.D/2:Math.max((Number.isFinite(+p.beadBall)?Math.max(1.6,+p.beadBall):2.4)/2,(bi.head||bi.tail)&&!Number.isFinite(+p.beadBall)?1.6:0),B=2*rb,rs=rb+(FITB?FITB.clearance:c),nr0=FITB?FITB.nr:0.7*rb,t=(Number.isFinite(+p.tilt)?Math.max(0,Math.min(40,+p.tilt)):Math.max(Math.abs(j.min),Math.abs(j.max),3))*Math.PI/180;
      let nr=nr0,m=FITB?FITB.m:kitMouthR(nr,rs,t,c);if(!FITB&&m>0.95*rb){m=0.95*rb;const k=Math.sqrt(Math.max(0,rs*rs-m*m));nr=Math.max(0.2*B,(m-c-k*Math.tan(t))*Math.cos(t));}const h0=Math.sqrt(Math.max(0,rs*rs-m*m)),L1=rC+1-h0;
      if(false&&dist<rC+rb+2*c+w-0.05)kitIssues.push({kind:'bead_gap',joint:j.name,message:'「'+j.name+'」の玉の間隔 '+round(dist,2)+' mm が、必要な '+round(rC+rb+2*c+w,2)+' mm（玉の半径＋ボールの半径＋隙間×2＋肉）より狭い'});
      if(rC-rs<0.8)kitIssues.push({kind:'bead_thin',joint:j.name,message:'「'+j.name+'」の玉（Ø'+round(2*rC,2)+'）は受けの肉が薄い（'+round(rC-rs,2)+' mm）'});
      s.ballShape={bead:true,v:2,...(FITB?{fit:true,maxTilt_deg:FITB.maxTilt_deg,mouthRatio:FITB.mouthRatio,clearance:FITB.clearance}:{}),center:jp.map(v=>round(v,4)),ball:round(B,3),socket:round(2*rs,3),mouth:round(2*m,3),neck:round(2*nr,3),wall:round(rC-rs,3),tilt:round(t*180/Math.PI,1),gap:round(dist,3)};
      // 受け（C）: 口の通り道（3段の円柱・親の側へ）→ 受けの球 → スリット2本
      const zOut=rC+0.3,z0=Math.max(0,h0-0.3),mz=r=>m+Math.max(0,r-h0)*Math.tan(t)+(r<h0?0:0);
      window.__kitStep='口';{const cone=await kitCone(jp,D,z0,zOut-z0,m,mz(zOut));set(SO.key,await kitBool('subtract',get(SO.key),cone));s.ballShape.mouthCone=[round(2*m,3),round(2*mz(zOut),3),round(zOut-z0,3)];} // 口: 受けの口（半径 m）から外の表面まで、傾き t の円すい台を1つだけ引く
      window.__kitStep='受け';const sock=await kitBall(jp,D,rs);set(SO.key,await kitBool('subtract',get(SO.key),sock));
      window.__kitStep='スリット';if(p.slits!==0){const F=kitFrame(jp,D),V=new THREE.Vector3().crossVectors(F.n,F.u),A1=F.u.clone().add(V).normalize(),A2=F.u.clone().sub(V).normalize();for(const nn of [A1,A2]){const sl=await kitSlab(jp,nn.toArray(),D,2*rs+1.6,h0+1.2,FITB?FITB.slitW:0.6);set(SO.key,await kitBool('subtract',get(SO.key),sl));}} // スリット: 受けのまわりだけ（受け＋0.8mm）。45°回して2本
      // 皿（P）: C と重なる所は C の中心まわりの球（半径 rC+c）で浅くえぐる → 首とボールを足す。首は P の受けの壁の中（受けの球の少し外）から出す
      // 皿: 受けの玉（中心 jp・半径 rC）に重なるほかの部品は、玉の中心まわりの球（半径 rC+c）でえぐる。玉は自分の中心まわりに回るので、振っても当たらない
      window.__kitStep='皿';if(FL||(bi.head&&!headPre.has(j.id))){const dsh=new THREE.Box3().setFromCenterAndSize(new THREE.Vector3().fromArray(jp),new THREE.Vector3(1,1,1).multiplyScalar(2*(rC+c)));for(const[key,m0]of made){if(key===SO.key)continue;const bd=m0.body;if(!bd||!bd.mesh)continue;if(!new THREE.Box3().setFromObject(bd.mesh).intersectsBox(dsh))continue;const dish=await kitBall(jp,D,rC+c);try{set(key,await kitBool('subtract',get(key),dish));}catch(e0){let ok3=false;for(const[dz,dr]of[[0.003,0.013],[0.031,0.047],[-0.057,0.071]]){try{const d3=await kitBall(jp.map((v,ii)=>v+(ii===2?dz:ii===0?dz*0.7:0)),D,rC+c+dr);set(key,await kitBool('subtract',get(key),d3));ok3=true;break;}catch(e1){}}if(!ok3){try{const F=kitFrame(jp,D);const sk=await kitRun('sketch.create',{frame:{origin:F.P.toArray(),n:F.n.toArray(),u:F.u.toArray()},shapes:[{type:'arc',p1:[0,-(rC+c)],p2:[rC+c,0],p3:[0,rC+c]}]});await kitRun('revolve',{sketch:sk.sketchId,deg:360});const d4=bodies[bodies.length-1];set(key,await kitBool('subtract',get(key),d4));ok3=true;}catch(e2){}} // 球の原形で引けないときは、回転体の球（面の分け方が違う）で引く
      if(!ok3){let cv=null;try{cv=commonVolume(get(key),dish).volume;}catch(_){}if(cv!==null&&cv<0.01){s.ballShape.dishSkipped=(s.ballShape.dishSkipped||[]).concat(String((made.get(key)&&made.get(key).pt&&made.get(key).pt.name)||key));}else kitIssues.push({kind:'bead_dish_failed',joint:j.name,part:String(key),message:'「'+j.name+'」の皿を部品 '+String((made.get(key)&&made.get(key).pt&&made.get(key).pt.name)||key)+' から引けなかった（重なりが残る）'});}}}
        window.__kitStep='第2の玉の皿';if(bi.head&&bi.c2&&!headPre.has(j.id)){const c2=bi.c2.map(v=>v*sc),r2=bi.r2*sc+c,b2=new THREE.Box3().setFromCenterAndSize(new THREE.Vector3().fromArray(c2),new THREE.Vector3(1,1,1).multiplyScalar(2*r2));for(const[key,m0]of made){if(key===SO.key||key===BA.key)continue;const bd=m0.body;if(!bd||!bd.mesh||!new THREE.Box3().setFromObject(bd.mesh).intersectsBox(b2))continue;const d2=await kitBall(c2,D,r2);set(key,await kitBool('subtract',get(key),d2));}
          {const bd=get(BA.key);if(bd&&new THREE.Box3().setFromObject(bd.mesh).intersectsBox(b2)){const d2=await kitBall(c2,D,r2);set(BA.key,await kitBool('subtract',get(BA.key),d2));}}}} // 肩・股: 第2の玉に重なる肩の部品も、その玉の中心・半径 R+c の球で引く（肩の球と第2の玉が 0.19mm3 重なっていた）
      else if(!bi.head&&dist<rP+rC+c){const dish=await kitBall(jp,D,rC+c);set(pa.key,await kitBool('subtract',get(pa.key),dish));}
      // 肩・股: ボールと首は、回る点から親の方向（D）へ進んで最初に当たる部品（玉1に実際に接する部品）から生やす。関節の親の部品が玉1から離れているとき（股は親が「重心左右」、玉1の上にあるのは「腰伸縮」）、ボールが本体から浮いた欠片になったため（第22波）
      let headReach=null,BAkey=BA.key;if(bi.head){try{const P0=new THREE.Vector3().fromArray(jp),Dv=new THREE.Vector3().fromArray(D),cand=[];for(const[key,m0]of made){if(key===SO.key||!m0.body||!m0.body.mesh)continue;cand.push({key,bb:new THREE.Box3().setFromObject(m0.body.mesh),M:null,body:m0.body});}
        const pref=cand.filter(cd=>cd.key===BA.key);for(const list of [pref,cand]){if(headReach!==null)break;outer:for(let tt=rC+c;tt<rC+c+40;tt+=0.25){const q=P0.clone().addScaledVector(Dv,tt);for(const cd of list){if(!cd.bb.containsPoint(q))continue;if(!cd.M)cd.M=kitMeshOf(cd.body);if(kitInside(cd.M,q.x,q.y+0.0071,q.z+0.0137)){headReach=tt;BAkey=cd.key;break outer;}}}}}catch(_){} // 親の部品に届くなら親を優先し、届かないときだけ、ほかの部品で最初に当たるもの
        if(headReach===null)kitIssues.push({kind:'bead_head_apart',joint:j.name,message:'「'+j.name+'」の首を伸ばしても、どの部品にも届かない'});s.ballShape.reach=headReach===null?null:round(headReach,3);s.ballShape.ballOn=BAkey;s.ballShape.ballOnParent=BAkey===BA.key;}
      window.__kitStep='ボール';const ball=await kitBall(jp,D,rb);try{set(BAkey,await kitBool('union',get(BAkey),ball));}catch(e0){const b2=await kitBall(jp,D,rb*0.995);set(BAkey,await kitBool('union',get(BAkey),b2));} // 同じ部品へ2つ目の股のボールを足すとき、ブーリアンが失敗することがあった（半径をわずかに変えてやり直す）
      const nL=FL?rC+c+1.4-rb*0.5:bi.head?Math.max(dist,rC+c+1.2,(headReach||0)+1.2)-rb*0.5:(dist<rP+rC+c?rC+c+0.6:Math.max(0.5,dist-Math.min(dist-rb,0.35*rP+c+0.5)))-rb*0.5;s.ballShape.neckLen=round(nL+rb*0.5-rs,3); /* 首: ボールから親の皿の底（C の中心から R_C+c）の少し奥まで。間隔が詰まるほど短い */const neck=await kitCyl(jp,D,nr,rb*0.5,nL);try{set(BAkey,await kitBool('union',get(BAkey),neck));}catch(e0){const n2=await kitCyl(jp,D,nr*0.99,rb*0.5,nL+0.13);set(BAkey,await kitBool('union',get(BAkey),n2));}}
    else if(s.style==='ball'&&KIT_POSE.made&&KIT_POSE.made.beads&&KIT_POSE.made.beads[j.id]){ // 数珠の球どうし: 親の球に受け（球の穴＋口を絞る円すいの通り道）、子の球は親の球（＋隙間）の形に削ってから、首つきのボールを足す
      const bi=KIT_POSE.made.beads[j.id],rP=bi.rp*sc,rC=bi.rc*sc,cC=new THREE.Vector3().fromArray(bi.cc.map(v=>v*sc)),P0=new THREE.Vector3().fromArray(jp),dist=cC.distanceTo(P0),w=Math.max(r.q.minWall,Number.isFinite(+p.wall)?+p.wall:1.2);
      const B=Math.max(3,Math.min(2*(rP-c-w),1.6*rC,2*dist)),rs=B/2+c,nr0=Math.min(0.35*B,0.7*rC),t=(Number.isFinite(+p.tilt)?Math.max(0,Math.min(40,+p.tilt)):Math.max(Math.abs(j.min),Math.abs(j.max),15))*Math.PI/180;
      let nr=nr0,m=kitMouthR(nr,rs,t,c);if(m>0.95*B/2){m=0.95*B/2;const k=Math.sqrt(Math.max(0,rs*rs-m*m));nr=Math.max(0.2*B,(m-c-k*Math.tan(t))*Math.cos(t));}const h0=Math.sqrt(Math.max(0,rs*rs-m*m)),L1=rP+1-h0;
      if(B<3.5||rP-rs<0.8)kitIssues.push({kind:'bead_thin',joint:j.name,message:'「'+j.name+'」の球（Ø'+round(2*rP,2)+'）は受けの肉が薄い（'+round(rP-rs,2)+' mm）'});
      s.ballShape={bead:true,center:jp.map(v=>round(v,4)),ball:round(B,3),socket:round(2*rs,3),mouth:round(2*m,3),neck:round(2*nr,3),wall:round(rP-rs,3),tilt:round(t*180/Math.PI,1),trim:round(rP+c,3)};
      const TT=[],tq=n=>{TT.push([n,Math.round(performance.now()-(TT.t||tJ))]);TT.t=performance.now();};s.ballShape.t=TT;
      const trim=await kitBall(jp,j.d,rP+c);tq('trim球');set(ch.key,await kitBool('subtract',get(ch.key),trim));tq('trim引');

      // 口から外へ広がる通り道（傾き t の円すい）を、外側に出ない3段の円柱で近似して引く（各段の半径は、その段の外の端での円すいの半径）
      const NS=3;let mouthR=[];for(let k=0;k<NS;k++){const z0=h0+L1*k/NS,z1=h0+L1*(k+1)/NS,rr=k===0?m:m+(z1-h0)*Math.tan(t);mouthR.push(round(rr,3));const cyl=await kitCyl(jp,j.d,rr,z0-(k?0.05:0),z1-z0+(k?0.05:0));set(pa.key,await kitBool('subtract',get(pa.key),cyl));}
      s.ballShape.mouthSteps=mouthR;
      const sock=await kitBall(jp,j.d,rs);tq('受け球');set(pa.key,await kitBool('subtract',get(pa.key),sock));tq('受け引'); // 受けの球は口の通り道のあとに引く（先に引くと、あとの円柱の引き算が効かないことがあった）
      tq('口');const ball=await kitBall(jp,j.d,B/2);tq('ボール球');set(ch.key,await kitBool('union',get(ch.key),ball));tq('ボール足');
      const neck=await kitCyl(jp,j.d,nr,0,dist);tq('首');set(ch.key,await kitBool('union',get(ch.key),neck));tq('首足');}
    else if(s.style==='ball'){const B=s.ball.dia,rs=s.socket.inner/2,mo=s.socket.mouth/2,h=Math.sqrt(Math.max(0,rs*rs-mo*mo)),w=s.socket.wall;
      // 球の中心は関節の点（回る中心）。親の側に高さ h の襟（輪）を足してから受けの球を引くと、襟の上の口の半径がちょうど mouth/2（< 球の半径）になる
      const F=kitFrame(jp,j.d);s.ballShape={center:jp.map(v=>round(v,4)),collar:round(h,4),mouth:round(2*mo,4),ball:B,tilt:s.socket.tilt_deg};
      const collar=await kitCyl(jp,j.d,rs+w,0,h);set(pa.key,await kitBool('union',get(pa.key),collar));
      const sock=await kitBall(jp,j.d,rs);set(pa.key,await kitBool('subtract',get(pa.key),sock));
      const ns=p.slits===0?0:(s.socket.slits||2);
      if(ns){const V=new THREE.Vector3().crossVectors(F.n,F.u);for(const nn of [F.u,V].slice(0,ns)){
        const sl=await kitSlab(F.P.clone().addScaledVector(F.n,-(rs+w)).toArray(),nn.toArray(),F.n.toArray(),2*(rs+w),h+rs+w,s.socket.slitW||0.6);set(pa.key,await kitBool('subtract',get(pa.key),sl));}}
      const ball=await kitBall(jp,j.d,B/2);set(ch.key,await kitBool('union',get(ch.key),ball));
      const neck=await kitCyl(jp,j.d,s.ball.neck/2,0,h+num(p.neckLen,4));set(ch.key,await kitBool('union',get(ch.key),neck));s.ballShape.neck=s.ball.neck;}
    else if(s.style==='slide'){const w=s.rail.width,h=s.rail.height;
      const groove=await kitCyl(jp,j.d,s.groove.width/2,j.min*sc-c,(j.max-j.min)*sc+2*c);set(pa.key,await kitBool('subtract',get(pa.key),groove));
      const rail=await kitCyl(jp,j.d,w/2,0,Math.max(h,1));set(ch.key,await kitBool('union',get(ch.key),rail));}
    }catch(e){kitIssues.push({kind:'build_failed',joint:j.name,message:'「'+j.name+'」の接続部を作れなかった: '+String(e&&e.message||e).slice(0,160)+(window.__kitStep?'（'+window.__kitStep+'）':'')});}finally{tick(j.name,tJ);
      const bad=kitIssues.slice(nIss).find(x=>x.kind==='build_failed');status.push({joint:j.name,type:j.type,style:s.style,made:!bad,reason:bad?bad.message:null,range:[j.min,j.max],...(s.fit?{fit:true,D:s.ball&&s.ball.dia,maxTilt_deg:s.socket&&s.socket.tilt_deg,clearance:s.clearance,mouthRatio:s.socket&&s.socket.squeeze}:{}),...(s.ballShape?{ball:{mouth:s.ballShape.mouth,neck:s.ballShape.neck,socket:s.ballShape.socket||(s.socket&&s.socket.inner),bead:!!s.ballShape.bead}}:{}),shape:s.ballShape?(s.ballShape.bead?'球の受け・口・首・ボール':'ボールと受け'):s.style==='slide'?'レールと溝':s.pin?(s.pin.pinPart?'ピン（別部品）と穴':'ピンと穴')+(s.stopperShape?'・ストッパー':''):s.peg?'ペグと穴':s.style,ms:Math.round(performance.now()-tJ)});}}
  // 3) 名前・成分・隠す
  const S=KIT.state;S.parts=[];let n=0;
  const hexOf=b=>{const c=bodyColors[b.colorIdx];if(c)return String(c).toLowerCase();const m=b.mesh&&b.mesh.material;return m&&m.color?'#'+m.color.getHexString():null;};
  for(const{pt,body}of made.values()){try{copyBodyAppearance(pt.bodies[0],body);}catch(_){} /* 色は元の体から（合体・引き算で新しくなった体は色を持たない） */
    // 色の違う体（胸のメーター・リベットなど）を1つにまとめた部品は、その体の表面だけを元の色で塗る（kind:'src'。元の体は隠して残っている）
    try{const base=hexOf(pt.bodies[0]),src=[];for(const b of pt.bodies.slice(1)){if(ptIsTone(b))continue;const h=hexOf(b),gw=bodyGlows[b.colorIdx]||null,g0=bodyGlows[pt.bodies[0].colorIdx]||null;if(h&&(h!==base||String(gw)!==String(g0)))src.push({id:'kit-src-'+b.colorIdx,kind:'src',src:b.colorIdx,color:h,...(bodyGlows[b.colorIdx]&&!/^#0{6}$/.test(bodyGlows[b.colorIdx])?{glow:String(bodyGlows[b.colorIdx]).toLowerCase()}:{}),...(scaled?{s:sc}:{})});}
      const keep=(PT.rules[body.colorIdx]||[]).filter(x=>x.kind!=='src');if(src.length)PT.rules[body.colorIdx]=keep.concat(src);}catch(_){}
    n++;S.parts.push({label:'部品'+String(n).padStart(2,'0'),colorIdx:body.colorIdx,compId:pt.compId,src:pt.name});}
  for(const e of extra){n++;S.parts.push({label:'部品'+String(n).padStart(2,'0'),colorIdx:e.body.colorIdx,compId:null,src:e.joint+'の'+e.kind});}
  // 4) 部品番号の凸文字（number:true）: 平らな面のうち、広い順に、関節の点から離れていて（穴・ピンに掛からない）、外へ 1mm 先が他の部品の箱に入らない面の真ん中へ、高さ 0.6mm の数字
  const numbered=[];if(p.number===true){const live=S.parts.map(pt=>({pt,b:kitByIdx(pt.colorIdx)})).filter(x=>x.b),JPs=assemblyJoints.map(j=>new THREE.Vector3().fromArray(JP(j)));
    for(const{pt,b}of live){const txt=pt.label.replace(/\D/g,'')||'0',others=live.filter(x=>x.b!==b).map(x=>new THREE.Box3().setFromObject(x.b.mesh).expandByScalar(0.3));
      try{if(b._cadDetailsDeferred)ensureBodyCadDetails(b);}catch(_){} /* 面の解析を後回しにしているので、番号を置く前にこの部品だけ解析する */
      const fs=(b.occtFaces||[]).filter(f=>f.planar&&f.normal&&f.center).map(f=>({f,a:faceAreaOf(f)})).sort((x,y)=>y.a-x.a);let done=null;
      for(const{f,a}of fs){const c=f.center,sz=Math.min(5,Math.max(2.5,Math.sqrt(a)*0.3));if(JPs.some(P=>P.distanceTo(c)<sz*2+4))continue;
        const probe=c.clone().addScaledVector(f.normal,1);if(others.some(B=>B.containsPoint(probe)))continue;
        try{const nb0=bodies.length;await kitRun('feature.emboss',{body:idxOf(kitByIdx(pt.colorIdx)),point:c.toArray(),text:txt,size:round(sz,2),height:0.6});if(!kitByIdx(pt.colorIdx)&&bodies.length>=nb0){const nb=bodies[bodies.length-1];try{copyBodyAppearance(b,nb);}catch(_){}pt.colorIdx=nb.colorIdx;}done={part:pt.label,text:txt,size:round(sz,2),at:c.toArray().map(v=>round(v,3))};break;}catch(_){}}
      numbered.push(done||{part:pt.label,text:txt,skipped:true});}}
  for(let i=skStart;i<sketches.length;i++)sketches[i].group.visible=false; // 穴・ピンの下書き（水色の半透明の面）は隠す（ほかの自動で作る形と同じ）
  S.hidden=hidden;if(scaled)S.scale=sc;else delete S.scale;kitReapply();
  // 全関節の「接続部あり／なし＋理由」（作らなかった関節も理由つき）
  for(let i=0;i<assemblyJoints.length;i++){const j=assemblyJoints[i];if(status.some(x=>x.joint===j.name))continue;const pa=r.byComp.get(j.parentId),ch=r.byComp.get(j.childId);
    status.push({joint:j.name,type:j.type,style:specs[i]&&specs[i].style,made:false,reason:!pa||!ch?'親か子の部品が無い（見えない体だけのリンクなど）':only&&!only.has(j.name)?'joints で選ばなかった':'不明'});}
  KIT.state.connectors=status.map(x=>({...x})); // kit.verify が「全関節に接続部があるか・首が口に当たらないか」を見る（実行中だけ。保存はしない）
  return{opsAdded:ops.length-ops0,scale:round(sc,6),...(kitIssues.length?{issues:kitIssues}:{}),...(kitSwallowed.length?{kit_swallowed:kitSwallowed}:{}),progress:prog,connectors:status,connectorsMade:status.filter(x=>x.made).length,connectorsSkipped:status.filter(x=>x.skipped).length,connectorsTotal:status.length,...(swallowedParts.length?{kit_swallowed_parts:swallowedParts}:{}),...(numbered.length?{numbers:numbered}:{}),parts:S.parts.map(pt=>({label:pt.label,from:pt.src,volume_mm3:round(massProps(kitByIdx(pt.colorIdx)).volume,3)})),hidden:hidden.length};}
function kitPartsBuilt(){return KIT.state.parts.map(pt=>({...pt,body:kitByIdx(pt.colorIdx)})).filter(pt=>pt.body);}
// 大きな模型の速い検証（fast。体が 40 を超えると自動。fast:false で従来どおり）: 関節ごとに、その関節で動く成分と動かない成分の組だけを、メッシュの粗い判定（kitMeshOverlap）で見る。
// 設計の姿勢でもう重なっている組は「既知の重なり」として、振ったときに増えた分だけを当たりにする（増分 > max(1 mm3, 既知の 25%)）。隙間（clearance）の距離は見ない（gapChecked:false）
// 関節でつながる親子の部品の、今の姿勢での表面どうしの距離（メッシュ: 重なれば 0、離れていれば頂点どうしの最短）。手足が胴・手首・足とつながっているかを見る
function kitJointGaps(){const out=[];const byComp=new Map();for(const c of components)byComp.set(c.id,c);
  const bs=id=>{const c=byComp.get(id);return c?c.idxs.map(i=>bodies.find(b=>b.colorIdx===i)).filter(b=>b&&!b.robotHidden&&b.mesh&&b.mesh.geometry):[];};
  const verts=b=>{const M=kitMeshOf(b),T=M.T,step=Math.max(3,Math.floor(T.length/3/1500)*3),mw=b.mesh.matrixWorld,P=[];const v=new THREE.Vector3();for(let i=0;i<T.length;i+=step){v.set(T[i],T[i+1],T[i+2]).applyMatrix4(mw);P.push(v.x,v.y,v.z);}return P;};
  for(const j of assemblyJoints){const A=bs(j.parentId),B=bs(j.childId);if(!A.length||!B.length)continue;let best=Infinity,ov=false;
    for(const x of A){x.mesh.updateMatrixWorld(true);for(const y of B){y.mesh.updateMatrixWorld(true);try{if(kitMeshOverlap(x,y,x.mesh.matrixWorld,y.mesh.matrixWorld,10).hits>=2){ov=true;best=0;continue;}}catch(_){}
      const pa=verts(x),pb=verts(y);for(let i=0;i<pa.length;i+=3)for(let k=0;k<pb.length;k+=3){const d=(pa[i]-pb[k])**2+(pa[i+1]-pb[k+1])**2+(pa[i+2]-pb[k+2])**2;if(d<best*best||best===Infinity)best=Math.min(best,Math.sqrt(d));}}}
    out.push({joint:j.name,parent:byComp.get(j.parentId)?.name,child:byComp.get(j.childId)?.name,gap_mm:round(best,3),overlap:ov});}
  return out;}
function kitVerifyFast(p,list,steps,c,beyond){
  const t0=performance.now(),ks=KIT.state.scale>0&&kitPartsBuilt().length?KIT.state.scale:1,KS=new THREE.Matrix4().makeScale(ks,ks,ks),KSi=new THREE.Matrix4().makeScale(1/ks,1/ks,1/ks);
  const kids=new Map();for(const j of assemblyJoints){if(!kids.has(j.parentId))kids.set(j.parentId,[]);kids.get(j.parentId).push(j.childId);}
  const below=id=>{const out=new Set([id]),st=[id];while(st.length){const x=st.pop();for(const k of kids.get(x)||[])if(!out.has(k)){out.add(k);st.push(k);}}return out;};
  const linked=new Set();for(const j of assemblyJoints){linked.add(j.parentId+'|'+j.childId);linked.add(j.childId+'|'+j.parentId);}
  const pairs=[];for(let a=0;a<list.length;a++)for(let b=a+1;b<list.length;b++){const A=list[a],B=list[b];if(!A.compId&&!B.compId)continue;if(A.compId&&A.compId===B.compId)continue;pairs.push({A,B,linked:!!(A.compId&&B.compId&&linked.has(A.compId+'|'+B.compId)),key:A.label+'|'+B.label});}
  const M=x=>{x.mesh.updateMatrixWorld(true);return ks===1?x.mesh.matrixWorld:new THREE.Matrix4().multiplyMatrices(KS,x.mesh.matrixWorld).multiply(KSi);};
  const boxOf=x=>{const bb=kitMeshOf(x).bb.clone();return bb.applyMatrix4(M(x));};
  const vol=pr=>{let v=0;for(const x of pr.A.bodies)for(const y of pr.B.bodies){if(!boxOf(x).intersectsBox(boxOf(y)))continue;v+=kitMeshOverlap(x,y,M(x),M(y),10).vol;}return v;};
  const base=new Map();for(const pr of pairs)base.set(pr.key,vol(pr));
  const known=pairs.filter(pr=>base.get(pr.key)>1).map(pr=>({pair:[pr.A.label,pr.B.label],volume_mm3:round(base.get(pr.key),1),linked:pr.linked}));
  const save=assemblyJoints.map(j=>j.value),out=[];let okAll=true,looked=0;const only=Array.isArray(p.joints)?new Set(p.joints.map(String)):null;
  for(const j of assemblyJoints){if(only&&!only.has(j.name))continue;const mv=below(j.childId),mine=pairs.filter(pr=>(mv.has(pr.A.compId))!==(mv.has(pr.B.compId)));
    const m0=j.min,m1=j.max,lo=m0-beyond,hi=m1+beyond,res={joint:j.name,type:j.type,design:[m0,m1],hits:[],minGap:null,stopper:null,pairs:mine.length};if(beyond>0)res.swept=[lo,hi];
    if(beyond>0){j.min=lo;j.max=hi;}
    for(let k=0;k<steps;k++){const v=lo+(hi-lo)*k/(steps-1);j.value=v;applyAssemblyToBodies();
      for(const pr of mine){looked++;const b0=base.get(pr.key),vv=vol(pr);if(vv-b0>Math.max(1,0.25*b0))res.hits.push({pair:[pr.A.label,pr.B.label],volume_mm3:round(vv,2),known_mm3:round(b0,2),gap_mm:null,linked:pr.linked,at:round(v,2)});}}
    j.min=m0;j.max=m1;j.value=save[assemblyJoints.indexOf(j)];applyAssemblyToBodies();
    const over=clampAssemblyJoint(j,m1+30),under=clampAssemblyJoint(j,m0-30);res.stopper={max:round(over,3),min:round(under,3),ok:Math.abs(over-m1)<=1&&Math.abs(under-m0)<=1};res.actual=[res.stopper.min,res.stopper.max];
    res.ok=!res.hits.length&&res.stopper.ok;if(!res.ok)okAll=false;out.push(res);}
  assemblyJoints.forEach((j,i)=>{j.value=save[i];});applyAssemblyToBodies();
  return{ok:okAll,fast:true,gapChecked:false,clearance:c,steps,scale:ks,parts:list.length,pairsChecked:looked,built:kitPartsBuilt().length>0,knownOverlaps:known,joints:out,
    problems:out.flatMap(r=>r.hits.map(h=>r.joint+'を '+h.at+' にしたとき '+h.pair.join(' と ')+' の重なりが '+h.known_mm3+' → '+h.volume_mm3+' mm3 に増える')).slice(0,50),note:'速い検証: メッシュの粗い判定（点 10×10×10）。設計の姿勢からある重なりは knownOverlaps に出し、増えた分だけを当たりにする'};}
// 接続部の確かめ: 作った部品があるとき、全関節に接続部があるか（無い関節は理由）と、ボール関節で可動域いっぱいに首を傾けても口の縁に当たらないか
// 口の半径 m・首の半径 nr・受けの半径 rs（口の深さ h0=√(rs²−m²)）で、傾き t のとき首の外側は口の高さで nr/cos t + h0·tan t。m − それ ≥ 隙間 − 0.01 なら当たらない
function kitConnectorCheck(c){const S=KIT.state.connectors;if(!S||!kitPartsBuilt().length)return null;const neck=[];
  for(const x of S){if(!x.made||!x.ball)continue;const m=x.ball.mouth/2,nr=x.ball.neck/2,rs=(x.ball.socket||0)/2,h0=Math.sqrt(Math.max(0,rs*rs-m*m)),t=Math.min(80,Math.max(Math.abs(x.range[0]),Math.abs(x.range[1])))*Math.PI/180;
    const cl=m-(nr/Math.cos(t)+h0*Math.tan(t));neck.push({joint:x.joint,tilt_deg:round(t*180/Math.PI,1),clear_mm:round(cl,3),ok:cl>=(x.fit?0:c)-0.01});}
  return{made:S.filter(x=>x.made).length,total:S.length,allMade:S.every(x=>x.made),missing:S.filter(x=>!x.made).map(x=>({joint:x.joint,reason:x.reason})),neckOk:neck.every(x=>x.ok),neckHits:neck.filter(x=>!x.ok),neckChecked:neck.length};}
async function kitVerify(p){
  if(p.connectors===true){const cc=kitConnectorCheck(Number.isFinite(+p.clearance)?+p.clearance:0.2);if(!cc)throw new Error('接続部の部品がまだ無い（kit.build apply:true で作ってから）');return{connectorsOnly:true,ok:cc.allMade&&cc.neckOk,...cc};}
  if(p.gaps===true){const g=kitJointGaps(),tol=Number.isFinite(+p.gapTol)?+p.gapTol:0.5,far=g.filter(x=>x.gap_mm>tol);return{gapsOnly:true,tolerance:tol,joints:g.length,apart:far,ok:!far.length,jointGaps:g};}
  const built=kitPartsBuilt();const useBuilt=built.length>0;const q=kitPrinter(p),c=Number.isFinite(+p.clearance)?+p.clearance:q.clearance,steps=Math.max(2,Math.min(37,Math.round(num(p.steps,9))));
  const list=useBuilt?built.map(pt=>({label:pt.label,compId:pt.compId,bodies:[pt.body]})):kitParts().parts.map(pt=>({label:pt.label,compId:pt.compId,bodies:pt.bodies}));
  const linked=new Set();for(const j of assemblyJoints){linked.add(j.parentId+'|'+j.childId);linked.add(j.childId+'|'+j.parentId);}
  const pairs=[],lpairs=[];for(let a=0;a<list.length;a++)for(let b=a+1;b<list.length;b++){const A=list[a],B=list[b];if(A.compId&&B.compId&&A.compId!==B.compId&&linked.has(A.compId+'|'+B.compId)){lpairs.push([A,B]);continue;}if(A.compId&&B.compId&&A.compId===B.compId)continue;if(!A.compId&&!B.compId)continue;pairs.push([A,B]);}
  const beyond=Math.max(0,num(p.beyond,0)); // 範囲の外まで振る（ストッパーが効いているかを見る）
  const nb=list.reduce((s,x)=>s+x.bodies.length,0);if(p.fast===true||(p.fast!==false&&nb>40))return kitVerifyFast(p,list,p.steps!==undefined?steps:3,c,beyond);
  // 体の B-rep は設計の姿勢のままなので、関節で動かした今の姿勢（mesh の行列）を掛けた形で調べる
  // 縮尺つきで作った部品（KIT.state.scale=k）: 関節の支点は設計の位置のままなので、姿勢の行列 M を S·M·S⁻¹（支点も k 倍・角度はそのまま）にして掛ける
  const ks=useBuilt&&KIT.state.scale>0?KIT.state.scale:1,KS=new THREE.Matrix4().makeScale(ks,ks,ks),KSi=new THREE.Matrix4().makeScale(1/ks,1/ks,1/ks);
  const posed=new Map(),P_=x=>{let s=posed.get(x);if(!s){x.mesh.updateMatrixWorld(true);const M=ks===1?x.mesh.matrixWorld:new THREE.Matrix4().multiplyMatrices(KS,x.mesh.matrixWorld).multiply(KSi);s=occtTransformShape(x.occtShape,M);posed.set(x,s);}return s;};
  const pCommon=(x,y)=>{const r=occtBoolean(P_(x),P_(y),'common');try{if(!occtShapeHasFaces(r))return 0;const g=new OCCT.GProp_GProps_1();OCCT.BRepGProp.VolumeProperties_1(r,g,false,false,false);const v=g.Mass();g.delete();return v;}finally{try{r.delete();}catch(_){}}};
  const pDist=(x,y)=>{const d=new OCCT.BRepExtrema_DistShapeShape_1();try{d.LoadS1(P_(x));d.LoadS2(P_(y));if(!d.Perform(new OCCT.Message_ProgressRange_1()))return Infinity;return d.Value();}finally{d.delete();}};
  const flush=()=>{for(const s of posed.values()){try{s.delete();}catch(_){}}posed.clear();};
  const check=()=>{flush();let worst=null;const bad=[];for(const[A,B]of pairs){let vol=0,dist=Infinity;for(const x of A.bodies)for(const y of B.bodies){if(!x.occtShape||!y.occtShape)continue;
      const ba=new THREE.Box3().setFromObject(x.mesh).expandByScalar(c+1),bb=new THREE.Box3().setFromObject(y.mesh);if(ks===1&&!ba.intersectsBox(bb))continue;
      try{vol+=pCommon(x,y);}catch(_){}try{dist=Math.min(dist,pDist(x,y));}catch(_){}}
    if(dist<Infinity&&(worst===null||dist<worst.dist))worst={dist,pair:[A.label,B.label]};
    if(vol>0.01||dist<c-0.01)bad.push({pair:[A.label,B.label],volume_mm3:round(vol,3),gap_mm:dist===Infinity?null:round(dist,4)});}
    for(const[A,B]of lpairs){let vol=0;for(const x of A.bodies)for(const y of B.bodies){if(!x.occtShape||!y.occtShape)continue;if(ks===1&&!new THREE.Box3().setFromObject(x.mesh).intersectsBox(new THREE.Box3().setFromObject(y.mesh)))continue;try{vol+=pCommon(x,y);}catch(_){}}if(vol>0.05)bad.push({pair:[A.label,B.label],volume_mm3:round(vol,3),gap_mm:0,linked:true});}
    return{worst,bad};};
  const save=assemblyJoints.map(j=>j.value),out=[];let okAll=true;
  const only=Array.isArray(p.joints)?new Set(p.joints.map(String)):null,vtl=Number.isFinite(+p.timeLimit)?Math.max(0,+p.timeLimit):0,vt0=performance.now();let vcut=0;
  for(const j of assemblyJoints){if(only&&!only.has(j.name))continue;if(vtl>0&&performance.now()-vt0>vtl){vcut++;continue;}const m0=j.min,m1=j.max;if(beyond>0){j.min=m0-beyond;j.max=m1+beyond;}const lo=j.min,hi=j.max,res={joint:j.name,type:j.type,design:[lo,hi],hits:[],minGap:null,stopper:null};
    for(let k=0;k<steps;k++){const v=lo+(hi-lo)*k/(steps-1);const jm0=j.min,jm1=j.max;j.value=v;applyAssemblyToBodies();const r=check();
      if(r.worst&&(res.minGap===null||r.worst.dist<res.minGap.dist))res.minGap={dist:round(r.worst.dist,4),pair:r.worst.pair,at:round(v,2)};
      for(const h of r.bad)res.hits.push({...h,at:round(v,2)});}
    j.min=m0;j.max=m1;const over=clampAssemblyJoint(j,m1+30),under=clampAssemblyJoint(j,m0-30);res.design=[m0,m1];if(beyond>0)res.swept=[lo,hi];res.stopper={max:round(over,3),min:round(under,3),ok:Math.abs(over-m1)<=1&&Math.abs(under-m0)<=1};
    res.actual=[res.stopper.min,res.stopper.max];res.ok=!res.hits.length&&res.stopper.ok;if(!res.ok)okAll=false;out.push(res);}
  flush();assemblyJoints.forEach((j,i)=>{j.value=save[i];});applyAssemblyToBodies();
  return{ok:okAll,clearance:c,steps,scale:ks,...(vcut?{timeCut:{skippedJoints:vcut,limit_ms:vtl}}:{}),parts:list.length,pairsChecked:pairs.length,built:useBuilt,joints:out,
    problems:out.flatMap(r=>r.hits.map(h=>r.joint+'を '+h.at+' にしたとき '+h.pair.join(' と ')+(h.volume_mm3>0.01?' が重なる（'+h.volume_mm3+' mm3）':' の隙間が '+h.gap_mm+' mm（'+c+' mm 未満）'))).slice(0,50)};}
reg({id:'kit.build',group:'kit',summary:'全部の関節を、プリントして動く接続部にする。apply:false（既定）は寸法の報告だけで何も変えない。apply:true は、パーツごとに元の体を複製して1つにし、ピン・穴・ボール・受け・レール・溝を実際の形にして（全部が履歴に載る。history.undo で戻る）、元の体を隠す。pinPart:true でピンを別の部品にする',
  params:{apply:'true=形を作る（既定 false）',fit:'{clearance,mouth}=ボールジョイントの規格（口＝mouth×ボール径・隙間 clearance。既定 0.86 / 0.1）。kit.coupon の試し刷りで決めた値を入れる。kit.fromPose の joints:\'main\' で作った模型は指定なしでもこの規格',style:'全関節の既定 style',clearance:'隙間 mm',pinDia:'ピン径 mm',pinLen:'ピンの長さ mm',pinPart:'true=ピンを別の部品にする',number:'true=部品番号を高さ 0.6mm の凸文字にする（平らな面・関節から離れた面）',printer:'kit.plan と同じ',targetHeight:'kit.plan と同じ'},example:{apply:false},
  async run(p){const r=kitPlan(p);const specs=assemblyJoints.map(j=>kitJointSpec(j,r.q,p,r.parts,r.byComp));
    const limited=[];assemblyJoints.forEach((j,i)=>{const sp=specs[i];if(!sp||!sp.fit||p.apply!==true)return;const lim=Math.floor(sp.socket.tilt_deg);if(lim>=1&&Math.max(Math.abs(j.min),Math.abs(j.max))>lim){limited.push({joint:j.name,from:[j.min,j.max],to:[Math.max(j.min,-lim),Math.min(j.max,lim)]});j.min=Math.max(j.min,-lim);j.max=Math.min(j.max,lim);}}); // 規格の球関節は、首が口の縁に当たる角度までしか動かせない（可動域をそこに合わせる）
    if(p.apply!==true)return{apply:false,scale:round(r.q.scale,6),partCount:r.parts.length,joints:specs,issues:r.issues};
    const t0=performance.now();const a=await kitApply(p,r,specs);return{apply:true,joints:specs,...(limited.length?{rangeLimited:limited}:{}),...a,ms:round(performance.now()-t0,1),undo:'history.undo を '+a.opsAdded+' 回で元に戻る'};}});
reg({id:'kit.verify',group:'kit',readonly:true,summary:'各関節を可動範囲いっぱいに振って（steps 刻み）、関節でつながらない部品どうしが重ならないこと・隙間が clearance 以上あること、範囲の外へは動かない（ストッパーが端で当たる）ことを確かめる。kit.build apply:true で作った部品があればそれを、無ければ元の体を調べる',
  params:{clearance:'必要な隙間 mm（既定 0.2）',steps:'刻みの数（既定 9）',beyond:'範囲の外まで振る角度（ストッパーが当たるかを見る。既定 0）',joints:'振る関節の名前の配列（省略=全部）',gaps:'true=振らずに、今の姿勢で関節でつながる親子の部品どうしの距離だけを返す（gapTol mm より離れた組を apart に）',connectors:'true=振らずに、接続部が全関節にあるか（無い関節は理由）と、ボール関節で可動域いっぱいに傾けても首が口に当たらないかだけを返す',fast:'true=速い検証（メッシュの粗い判定・既知の重なりからの増分だけ。体が 40 を超えると自動。false で従来の精密な検証）',timeLimit:'時間の上限 ms（既定 0=無制限。超えたら残りの関節は振らずに timeCut で返す）',printer:'kit.plan と同じ'},example:{steps:9},
  async run(p){const t0=performance.now();const r=await kitVerify(p);if(!r.connectorsOnly&&!r.gapsOnly){const cc=kitConnectorCheck(Number.isFinite(+p.clearance)?+p.clearance:0.2);if(cc)r.connectors=cc;}r.ms=round(performance.now()-t0,1);return r;}});
// ---- kit.layout（向き・プレートへの配置・ランナー）と kit.export（3MF 色つき・STL）・kit.manual（説明書）第14波・続き2 --------
// 三角形（Z上・mm）の上で計算する。体の形も履歴も変えない（読み取りだけ）。
function kitPartTris(pt,scale){const T=[];for(const b of pt.bodies){if(!b.mesh.visible&&!pt.forceAll)continue;for(const t of bodyTrisZup(b))T.push(t.map(v=>[v[0]*scale,v[1]*scale,v[2]*scale]));}return T;}
const KIT_ROTS=[ // 6つの向き（どの面を下にするか）。x→x', y→y', z→z' の行列（行ごと）
  {name:'そのまま（-Z が下）',m:[[1,0,0],[0,1,0],[0,0,1]]},{name:'+Z が下',m:[[1,0,0],[0,-1,0],[0,0,-1]]},
  {name:'-Y が下',m:[[1,0,0],[0,0,-1],[0,1,0]]},{name:'+Y が下',m:[[1,0,0],[0,0,1],[0,-1,0]]},
  {name:'-X が下',m:[[0,0,-1],[0,1,0],[1,0,0]]},{name:'+X が下',m:[[0,0,1],[0,1,0],[-1,0,0]]}];
const kitMul=(m,v)=>[m[0][0]*v[0]+m[0][1]*v[1]+m[0][2]*v[2],m[1][0]*v[0]+m[1][1]*v[1]+m[1][2]*v[2],m[2][0]*v[0]+m[2][1]*v[1]+m[2][2]*v[2]];
function kitOrientScore(T){ // 下の面積（台に付く）と、45°を超えて下を向く面（オーバーハング）の面積
  let z0=Infinity;for(const t of T)for(const v of t)z0=Math.min(z0,v[2]);let bottom=0,over=0;const c45=Math.cos(Math.PI/4);
  for(const t of T){const a=t[0],b=t[1],c=t[2],ux=b[0]-a[0],uy=b[1]-a[1],uz=b[2]-a[2],vx=c[0]-a[0],vy=c[1]-a[1],vz=c[2]-a[2];
    const nx=uy*vz-uz*vy,ny=uz*vx-ux*vz,nz=ux*vy-uy*vx,L=Math.hypot(nx,ny,nz);if(L<1e-12)continue;const area=L/2,cz=nz/L;
    const onBed=Math.max(a[2],b[2],c[2])-z0<1e-4;if(cz<-0.999&&onBed){bottom+=area;continue;}if(cz<-c45)over+=area;}
  return{bottom,over};}
function kitOrient(T,mode){
  let best=null;const cands=mode==='flat'?KIT_ROTS.slice(0,1):KIT_ROTS;
  for(const R of cands){const U=T.map(t=>t.map(v=>kitMul(R.m,v)));const s=kitOrientScore(U);if(!best||s.over<best.s.over-1e-6||(Math.abs(s.over-best.s.over)<=1e-6&&s.bottom>best.s.bottom+1e-6))best={R,U,s};}
  return best;}
function kitBox(T){const mn=[Infinity,Infinity,Infinity],mx=[-Infinity,-Infinity,-Infinity];for(const t of T)for(const v of t)for(let k=0;k<3;k++){mn[k]=Math.min(mn[k],v[k]);mx[k]=Math.max(mx[k],v[k]);}return{mn,mx,sz:mx.map((v,k)=>v-mn[k])};}
function kitBoxTris(x0,y0,z0,x1,y1,z1){const P=[[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];
  const F=[[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];return F.map(f=>f.map(i=>P[i].slice()));}
function kitLayout(p){
  const r=kitPlan(p),q=r.q,gap=Number.isFinite(+p.gap)?Math.max(0,+p.gap):4,mode=p.orient==='flat'?'flat':'auto';
  const built=kitPartsBuilt();const src=built.length?built.map(pt=>({label:pt.label,name:pt.src,bodies:[pt.body],forceAll:true})):r.parts.map(pt=>({label:pt.label,name:pt.name,bodies:pt.bodies}));
  const fs=built.length&&KIT.state.scale>0?1:q.scale; // 縮尺つきで作った部品は、もう縮尺後の mm
  const items=[];for(const pt of src){const T=kitPartTris(pt,fs);if(!T.length)continue;const o=kitOrient(T,mode);const B=kitBox(o.U);
    const col=pt.bodies.map(b=>bodyColors[b.colorIdx]).find(Boolean)||'#b9c2cc';items.push({label:pt.label,name:pt.name,tris:o.U,box:B,orient:o.R.name,overhang_mm2:round(o.s.over,2),bottom_mm2:round(o.s.bottom,2),color:col});}
  // 大きさの順に棚詰め（行ごとに左から）。載らなければ次のプレート
  items.sort((a,b)=>Math.max(b.box.sz[0],b.box.sz[1])-Math.max(a.box.sz[0],a.box.sz[1]));
  // 同じ数珠の球は、根元から順に続けて並べる（一番大きい球の位置にまとめる）
  {for(const it of items)it.chain=kitChainOf(it.name);if(items.some(it=>it.chain)){const out=[],done=new Set();for(const it of items){if(done.has(it))continue;if(!it.chain){out.push(it);done.add(it);continue;}
    const grp=items.filter(x=>x.chain&&x.chain.link===it.chain.link).sort((a,b)=>a.chain.k-b.chain.k);for(const x of grp){out.push(x);done.add(x);}}items.splice(0,items.length,...out);}}
  const W=q.plate[0],D=q.plate[1],H=q.plate[2],plates=[];let cur=null;const tooBig=[];
  // ランナー付きは、行ごとに下へ横のランナー（太さ 1.6）を置き、部品の下の縁から gateLen（既定 4 mm）離して繋ぐ。その分だけ行の間を空ける
  const rnOn=p.runner===true,gl=Number.isFinite(+p.gateLen)?Math.max(0.5,+p.gateLen):4,ry=rnOn?1.6+gl:0;
  // ベッドの縁の使えない幅 edge（既定 = gap。今までと同じ）。ランナー付きは枠（余白＋1.6mm）が縁の内側に入るよう、枠の分を先に引いた領域に詰める
  const edge=Number.isFinite(+p.edge)?Math.max(0,+p.edge):gap,lo=Math.max(edge,rnOn?Math.min(gap/2,2)+1.6:0),maxP=Number.isFinite(+p.maxPlates)&&+p.maxPlates>=1?Math.floor(+p.maxPlates):Infinity,tooBigWhy=[],overflow=[];
  const newPlate=()=>{if(plates.length>=maxP)return false;cur={no:plates.length+1,items:[],x:lo,y:lo+ry,rowH:0};plates.push(cur);return true;};
  for(const it of items){let w=it.box.sz[0],d=it.box.sz[1];if(w>W-2*lo&&d<=W-2*lo&&w<=D-2*lo-ry){it.tris=it.tris.map(t=>t.map(v=>[v[1],-v[0],v[2]]));it.box=kitBox(it.tris);[w,d]=[d,w];it.orient+='・90°回す';}
    if(w>W-2*lo||d>D-2*lo-ry||it.box.sz[2]>H){tooBig.push(it.label);tooBigWhy.push({part:it.label,size:it.box.sz.map(v=>round(v,1)),usable:[round(W-2*lo,1),round(D-2*lo-ry,1),H],reason:it.box.sz[2]>H?'高さがベッドの高さを超える':'縁の余白'+(rnOn?'とランナーの枠':'')+'を引いたベッドの広さ（'+round(W-2*lo,1)+'×'+round(D-2*lo-ry,1)+' mm）に入らない'});continue;}
    if(!cur&&!newPlate()){overflow.push(it.label);continue;}if(cur.x+w>W-lo){cur.x=lo;cur.y+=cur.rowH+gap+ry;cur.rowH=0;}if(cur.y+d>D-lo){if(!newPlate()){overflow.push(it.label);continue;}}it.rowY=cur.y;
    const dx=cur.x-it.box.mn[0],dy=cur.y-it.box.mn[1],dz=-it.box.mn[2];it.tris=it.tris.map(t=>t.map(v=>[v[0]+dx,v[1]+dy,v[2]+dz]));it.box=kitBox(it.tris);it.plate=cur.no;
    cur.items.push(it);cur.x+=w+gap;cur.rowH=Math.max(cur.rowH,d);}
  // ランナー（任意・runner:true）: 各プレートの外周の枠（1.6mm角）と、各部品の「台に付く面の縁」のうち枠に一番近い平らな所から、枠へまっすぐのゲート。
  // ゲートは幅 gateWidth（既定 1.2）・厚さ gateThick（既定 1.0）で、部品の側の端 1.2mm は幅 gateTip（既定 0.5）・厚さ 0.6 まで細くする（ニッパーで切りやすい）。
  // 底の縁なので、穴・ピン・関節や見える面には付かない。ほかの部品の箱を横切る向きは使わない。枠がプレートに収まらなければ枠を作らず reason を返す
  const runner=p.runner===true,runners=[],runnerSkip=[];
  const gw=Number.isFinite(+p.gateWidth)?Math.max(0.4,+p.gateWidth):1.2,gt=Number.isFinite(+p.gateThick)?Math.max(0.4,+p.gateThick):1.0,tw=Number.isFinite(+p.gateTip)?Math.max(0.2,Math.min(gw,+p.gateTip)):0.5,tt=Math.min(gt,0.6),tipL=1.2;
  const hexa=(P)=>{const F=[[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];return F.map(f=>f.map(i=>P[i].slice()));};
  const gateTris=(px,py,dir,L)=>{ // (px,py) 部品の縁の点。dir: 枠へ向かう単位ベクトル（軸方向）。L: 縁から枠の内側までの長さ。部品へ 0.1 食い込ませる
    const ux=dir[0],uy=dir[1],nx=-uy,ny=ux,pt=(d,w,z)=>[px+ux*d+nx*w,py+uy*d+ny*w,z];const T=[];const tl=Math.min(tipL,L*0.5);
    const box=(d0,d1,w0,w1,z0,z1)=>hexa([pt(d0,-w0,z0),pt(d1,-w1,z0),pt(d1,w1,z0),pt(d0,w0,z0),pt(d0,-w0,z1),pt(d1,-w1,z1),pt(d1,w1,z1),pt(d0,w0,z1)]);
    T.push(...box(tl,L+0.1,gw/2,gw/2,0,gt));                         // 太い棒（枠に 0.1 食い込む）
    // 細くなる所: 部品の側 (d=-0.1) は tw/tt、棒の側 (d=tl) は gw/gt
    T.push(...hexa([pt(-0.1,-tw/2,0),pt(tl,-gw/2,0),pt(tl,gw/2,0),pt(-0.1,tw/2,0),pt(-0.1,-tw/2,tt),pt(tl,-gw/2,gt),pt(tl,gw/2,gt),pt(-0.1,tw/2,tt)]));return T;};
  if(runner)for(const pl of plates){if(!pl.items.length)continue;const bb=kitBox(pl.items.flatMap(i=>i.tris)),f=1.6,m=Math.min(gap/2,2);
    const rows=[...new Set(pl.items.map(i=>i.rowY))].sort((a,b)=>a-b);
    const x0=bb.mn[0]-m-f,y0=rows[0]-gl-f,x1=bb.mx[0]+m+f,y1=bb.mx[1]+m+f;
    if(x0<-1e-6||y0<-1e-6||x1>W+1e-6||y1>D+1e-6||m<0.5){runnerSkip.push({plate:pl.no,reason:'枠がプレートに収まらない（余白 gap を '+(m<0.5?'1 mm 以上':'大きく')+'するか、プレートを大きくする）'});continue;}
    const T=[...kitBoxTris(x0,y0,0,x1,y0+f,f),...kitBoxTris(x0,y1-f,0,x1,y1,f),...kitBoxTris(x0,y0,0,x0+f,y1,f),...kitBoxTris(x1-f,y0,0,x1,y1,f)];const gates=[];
    for(const ryy of rows.slice(1))T.push(...kitBoxTris(x0,ryy-gl-f,0,x1,ryy-gl,f)); // 行の下の横のランナー
    const ix0=x0+f,iy0=y0+f,ix1=x1-f,iy1=y1-f,boxes=pl.items.map(i=>i.box);
    for(const it of pl.items){const bot=[];for(const t of it.tris)for(const v of t)if(v[2]<0.02)bot.push(v);if(!bot.length){gates.push({part:it.label,missing:true});continue;}
      const cands=[];for(const[dir,ext,lim]of[[[0,-1],'ymin',it.rowY-gl],[[0,1],'ymax',iy1],[[-1,0],'xmin',ix0],[[1,0],'xmax',ix1]]){
        const ax=dir[0]?0:1,sg=dir[0]+dir[1],e=sg>0?Math.max(...bot.map(v=>v[ax])):Math.min(...bot.map(v=>v[ax]));
        const edge=bot.filter(v=>Math.abs(v[ax]-e)<0.05).map(v=>v[1-ax]).sort((a,b)=>a-b);if(!edge.length)continue;
        const lo=edge[0],hi=edge[edge.length-1],flat=hi-lo>=tw+0.2; // 平らな縁が無い（丸い・とがった）向きは、一番外の点に繋ぐ（後回し）
        const along=(lo+hi)/2,L=sg>0?lim-e:e-lim;if(L<0.3)continue;const px=ax===0?e:along,py=ax===0?along:e;
        const g0=[Math.min(px,px+dir[0]*L)-gw/2*(dir[1]?1:0),Math.min(py,py+dir[1]*L)-gw/2*(dir[0]?1:0)],g1=[Math.max(px,px+dir[0]*L)+gw/2*(dir[1]?1:0),Math.max(py,py+dir[1]*L)+gw/2*(dir[0]?1:0)];
        const cross=boxes.some(B=>B!==it.box&&g0[0]<B.mx[0]+0.3&&g1[0]>B.mn[0]-0.3&&g0[1]<B.mx[1]+0.3&&g1[1]>B.mn[1]-0.3);if(cross)continue;
        cands.push({dir,L,px,py,flat,edge:round(hi-lo,2)});}
      cands.sort((a,b)=>((a.flat?0:2)+(a.dir[1]===-1?0:1)-((b.flat?0:2)+(b.dir[1]===-1?0:1)))||a.L-b.L);/* 下の縁（行のランナーへ gateLen）を先に。無ければ枠の近い辺 */const c=cands[0];if(!c){gates.push({part:it.label,missing:true});continue;}
      T.push(...gateTris(c.px,c.py,c.dir,c.L));gates.push({part:it.label,width:gw,thick:gt,tip:tw,tipThick:tt,length:round(c.L,2),at:[round(c.px,2),round(c.py,2)],dir:c.dir,edge_mm:c.edge,flat:c.flat});}
    // つながり: 枠＝1つ。ゲートのある部品は枠とつながる
    const pieces=1+pl.items.length,joined=1+gates.filter(g=>!g.missing).length;
    runners.push({plate:pl.no,tris:T,gates,rows:rows.length,gateLen:gl,frame:[x0,y0,x1,y1].map(v=>round(v,2)),connected:pieces-joined+1,missing:gates.filter(g=>g.missing).map(g=>g.part)});}
  const PLA=1.24;let vol=0;const rows=[];
  for(const pl of plates)for(const it of pl.items){const v=MIO().meshVolume?Math.abs(MIO().meshVolume(it.tris)):0;vol+=v;rows.push({part:it.label,name:it.name,...(it.chain?{group:it.chain.short+it.chain.k,chain:it.chain.short}:{}),plate:it.plate,orient:it.orient,pos:[round(it.box.mn[0],2),round(it.box.mn[1],2)],size:it.box.sz.map(v=>round(v,2)),overhang_mm2:it.overhang_mm2,volume_mm3:round(v,2)});}
  const use=plates.map(pl=>({plate:pl.no,parts:pl.items.length,use:round(pl.items.reduce((a,i)=>a+i.box.sz[0]*i.box.sz[1],0)/(W*D),4)}));
  return{q,gap,edge,maxPlates:Number.isFinite(maxP)?maxP:null,tooBigWhy,overflow,items:plates.flatMap(pl=>pl.items),plates,runners,runnerSkip,rows,use,tooBig,volume_mm3:vol,grams:round(vol/1000*PLA,2),minutes:round(vol/1000/0.12,0)}; // 速度の目安 0.12 cm3/分（0.4mmノズル・0.2mm層の FDM の普通の速さ）
}
function kitLayoutSvg(L,plateNo){const W=L.q.plate[0],D=L.q.plate[1],pl=L.plates.find(x=>x.no===plateNo);if(!pl)throw new Error('プレート '+plateNo+' が無い');
  const s=[];s.push('<svg xmlns="http://www.w3.org/2000/svg" viewBox="-5 -5 '+(W+10)+' '+(D+10)+'" width="'+Math.round((W+10)*3)+'" height="'+Math.round((D+10)*3)+'">');
  s.push('<rect x="0" y="0" width="'+W+'" height="'+D+'" fill="#f4f5f7" stroke="#888" stroke-width="0.6"/>');
  const ru=L.runners.find(x=>x.plate===plateNo);
  const poly=(t,fill)=>'<polygon points="'+t.map(v=>v[0].toFixed(2)+','+(D-v[1]).toFixed(2)).join(' ')+'" fill="'+fill+'" stroke="none"/>';
  if(ru)for(const t of ru.tris)s.push(poly(t,'#9aa3ad'));
  for(const it of pl.items){const up=it.tris.filter(t=>{const a=t[0],b=t[1],c=t[2];return(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])>1e-9;});
    s.push('<g data-part="'+it.label+'">');for(const t of up.length>6000?[]:up)s.push(poly(t,it.color));
    s.push('<rect x="'+it.box.mn[0].toFixed(2)+'" y="'+(D-it.box.mx[1]).toFixed(2)+'" width="'+it.box.sz[0].toFixed(2)+'" height="'+it.box.sz[1].toFixed(2)+'" fill="none" stroke="#333" stroke-width="0.4"/>');
    { // 部品番号だけを、箱の外の上（入らなければ下）に小さく。右端では右寄せにしてプレートの中に収める
      const num=String(it.label).replace(/\D/g,'')||it.label,fsz=Math.max(2.2,Math.min(3.2,Math.min(it.box.sz[0],it.box.sz[1])*0.5)),wTxt=num.length*fsz*0.62;
      let ty=D-it.box.mx[1]-0.6;if(ty-fsz<0)ty=D-it.box.mn[1]+fsz+0.4;let tx=it.box.mn[0],anchor='start';if(tx+wTxt>W){tx=it.box.mx[0];anchor='end';}
      s.push('<text x="'+tx.toFixed(2)+'" y="'+ty.toFixed(2)+'" font-size="'+fsz.toFixed(2)+'" fill="#111" text-anchor="'+anchor+'" data-label="'+it.label+'">'+num+'</text>');
      if(it.chain){const gy=ty-fsz-0.2>0?ty-fsz-0.2:D-it.box.mn[1]+2*fsz+0.6;s.push('<text x="'+tx.toFixed(2)+'" y="'+gy.toFixed(2)+'" font-size="'+(fsz*0.85).toFixed(2)+'" fill="#555" text-anchor="'+anchor+'" data-group="'+it.chain.short+'">'+it.chain.short+it.chain.k+'</text>');} // 数珠の名前と根元からの番号
      s.push('</g>');}}
  s.push('<text x="0" y="'+(D+3.6)+'" font-size="3" fill="#555">プレート '+plateNo+'（'+W+'×'+D+' mm）</text></svg>');/* 名前はベッドの外（下）に。部品やランナーに重ねない */return s.join('');}
function kitWatertight(T){const m=new Map(),key=v=>v.map(x=>Math.round(x*1e4)).join(',');let bad=0;
  for(const t of T)for(let k=0;k<3;k++){const a=key(t[k]),b=key(t[(k+1)%3]);const e=a<b?a+'|'+b:b+'|'+a;m.set(e,(m.get(e)||0)+1);}
  for(const v of m.values())if(v!==2)bad++;return{edges:m.size,badEdges:bad,watertight:bad===0};}
function kit3mfColor(objs){ // write3mf の結果に色（basematerials）を足す。オブジェクトごとに pid/pindex
  const M=MIO(),u8=M.write3mf(objs.map(o=>({name:o.name,tris:o.tris})),{title:'CadKit プラモデル'});const files=M.zipRead(u8);const mf=files.find(f=>f.name==='3D/3dmodel.model');
  let x=M.utf8decode(mf.data);const cols=[...new Set(objs.map(o=>o.color))];
  x=x.replace(' <resources>',' <resources>\n  <basematerials id="'+(objs.length+1)+'">'+cols.map(c=>'<base name="'+c+'" displaycolor="'+c.toUpperCase()+'FF"/>').join('')+'</basematerials>');
  objs.forEach((o,i)=>{x=x.replace('<object id="'+(i+1)+'" type="model"','<object id="'+(i+1)+'" type="model" pid="'+(objs.length+1)+'" pindex="'+cols.indexOf(o.color)+'"');});
  if(objs.some(o=>o.triColors)){const tcAll=objs.flatMap(o=>o.triColors||o.tris.map(()=>o.color)),all=[...new Set(tcAll.concat(objs.map(o=>o.color)))],mid=objs.length+1;
    x=x.replace(new RegExp('<basematerials id="'+mid+'">[^]*?</basematerials>'),'<basematerials id="'+mid+'">'+all.map(c=>'<base name="'+c+'" displaycolor="'+c.toUpperCase()+'FF"/>').join('')+'</basematerials>');
    objs.forEach((o,i)=>{x=x.replace(new RegExp('(<object id="'+(i+1)+'" type="model" pid="'+mid+'" pindex=")\\d+"'),'$1'+all.indexOf(o.color)+'"');});
    let k=0;x=x.replace(/<triangle ([^>]*?)\/>/g,(m0,a)=>'<triangle '+a+' pid="'+mid+'" p1="'+all.indexOf(tcAll[k++])+'"/>');}
  return M.zipWrite(files.map(f=>f.name==='3D/3dmodel.model'?{name:f.name,data:M.utf8encode(x)}:{name:f.name,data:f.data}));}
reg({id:'kit.layout',group:'kit',readonly:true,summary:'部品を、サポートが少ない向き（45°を超えて下を向く面が一番少なく、台に付く面が一番広い向き）にして、プレートへ大きさの順に並べる。載らなければ次のプレート。runner:true でプラモのランナー風の枠とゲート（太さ1.0・首0.6mm）を付ける。svg:true でプレートの上から見た図',
  params:{printer:'kit.plan と同じ（plate など）',targetHeight:'全体の高さ mm',gap:'部品の間隔 mm（既定 4）',orient:'auto|flat',runner:'true=ランナー付き（枠と、各部品の底の縁から枠へのゲート。既定 false）',gateWidth:'ゲートの幅 mm（既定 1.2）',gateThick:'ゲートの厚さ mm（既定 1.0）',gateTip:'ゲートの部品の側の幅 mm（既定 0.5。ニッパーで切る所）',gateLen:'ランナーから部品までのゲートの長さ mm（既定 4）',edge:'ベッドの縁の使えない幅 mm（既定 = gap）',maxPlates:'プレートの最大枚数（既定 なし。入りきらない部品は overflow）',svg:'true=プレートごとの SVG も返す'},example:{gap:4,runner:true,svg:true},
  run(p){const t0=performance.now();const L=kitLayout(p);
    return{scale:round(L.q.scale,6),plate:L.q.plate,gap:L.gap,plates:L.use,parts:L.rows,tooBig:L.tooBig,...(L.tooBigWhy.length?{tooBigWhy:L.tooBigWhy}:{}),...(L.overflow.length?{overflow:L.overflow,overflowReason:'最大枚数 maxPlates（'+L.maxPlates+' 枚）に入りきらない'}:{}),edge:L.edge,runners:L.runners.map(r=>({plate:r.plate,gates:r.gates,frame:r.frame,connected:r.connected,missing:r.missing})),...(L.runnerSkip.length?{runnerSkipped:L.runnerSkip}:{}),
      material:{volume_mm3:round(L.volume_mm3,1),grams_PLA:L.grams,minutes_estimate:L.minutes,note:'PLA 1.24 g/cm3・速さの目安 0.12 cm3/分で計算（実際はスライサーで確かめる）'},
      ...(p.svg?{svg:L.plates.map(pl=>kitLayoutSvg(L,pl.no))}:{}),ms:round(performance.now()-t0,1)};}});
reg({id:'kit.export',group:'kit',readonly:true,summary:'配置した部品を書き出す。format:"3mf"（部品ごとのオブジェクト・部品の名前・色・プレートの位置。base64 の ZIP）か "stl"（プレートごとに1つの ASCII STL）。水密かどうか（辺がちょうど2枚の三角形で共有されるか）も返す',
  params:{format:'3mf|stl',plate:'プレート番号（既定 1）。"all"=全プレートを1つの 3MF に（プレートごとのオブジェクト）',runner:'true=ランナーも入れる',printer:'kit.plan と同じ',targetHeight:'全体の高さ mm',gap:'間隔 mm'},example:{format:'3mf'},
  run(p){const L=kitLayout(p);
    if(p.plate==='all'){ // 全プレートをまとめた1つの 3MF（プレートごとに1つのオブジェクト「プレートN」。重ならないよう X 方向へベッドの幅＋10 mm ずつずらす）
      const objs=L.plates.filter(pl=>pl.items.length).map((pl,k)=>{const ru=L.runners.find(r=>r.plate===pl.no),dx=k*(L.q.plate[0]+10),tris=[],tc=[];
        for(const it of pl.items)for(const t of it.tris){tris.push(t.map(v=>[v[0]+dx,v[1],v[2]]));tc.push(/^#[0-9a-f]{6}$/i.test(it.color)?it.color:'#b9c2cc');}
        if(ru&&p.runner)for(const t of ru.tris){tris.push(t.map(v=>[v[0]+dx,v[1],v[2]]));tc.push('#9aa3ad');}
        return{name:'プレート'+pl.no,tris,color:'#9aa3ad',triColors:tc,parts:pl.items.length,connected:ru?ru.connected:null};});
      if(!objs.length)throw new Error('配置する部品が無い');const u8=kit3mfColor(objs);
      return{format:'3mf',plate:'all',plates:objs.length,objects:objs.length,names:objs.map(o=>o.name),parts:objs.map(o=>o.parts),connected:objs.map(o=>o.connected),bytes:u8.length,base64:MIO().b64encode(u8),offset_mm:L.q.plate[0]+10};}
    const no=Math.round(num(p.plate,1)),pl=L.plates.find(x=>x.no===no);if(!pl)throw new Error('プレート '+no+' が無い（'+L.plates.length+' 枚）');
    const objs=pl.items.map(it=>({name:it.label+' '+it.name,tris:it.tris,color:/^#[0-9a-f]{6}$/i.test(it.color)?it.color:'#b9c2cc'}));const ru=L.runners.find(r=>r.plate===no);if(ru&&p.runner)objs.push({name:'ランナー',tris:ru.tris,color:'#9aa3ad'});
    const tight=objs.map(o=>({name:o.name,...kitWatertight(o.tris)}));const f=String(p.format||'3mf').toLowerCase();
    const skip=(L.runnerSkip||[]).find(x=>x.plate===no);
    if(ru&&p.runner){ // ランナー付きは、部品とランナーを1つのオブジェクト（つながった一枚のプレート）にする。3MF は三角形ごとに色
      const tris=[],tc=[];for(const o of objs)for(const t of o.tris){tris.push(t);tc.push(o.color);}
      const one={name:'プレート'+no+'（ランナー付き・部品 '+pl.items.length+'）',tris,color:'#9aa3ad',triColors:tc};
      if(f==='3mf'){const u8=kit3mfColor([one]);return{format:'3mf',plate:no,objects:1,parts:pl.items.length,runner:true,gates:ru.gates.length,connected:ru.connected,bytes:u8.length,base64:MIO().b64encode(u8),watertight:tight,colors:[...new Set(tc)]};}
      if(f==='stl'){const t=MIO().writeStlAscii(tris,'cadkit_kit_plate'+no+'_runner');return{format:'stl',plate:no,objects:1,parts:pl.items.length,runner:true,gates:ru.gates.length,connected:ru.connected,bytes:t.length,text:t,watertight:tight};}}
    const sk=skip&&p.runner?{runnerSkipped:skip.reason}:{};
    if(f==='3mf'){const u8=kit3mfColor(objs);return{...sk,format:'3mf',plate:no,objects:objs.length,bytes:u8.length,base64:MIO().b64encode(u8),watertight:tight,colors:[...new Set(objs.map(o=>o.color))]};}
    if(f==='stl'){const all=objs.flatMap(o=>o.tris);const t=MIO().writeStlAscii?MIO().writeStlAscii(all,'cadkit_kit_plate'+no):null;if(!t)throw new Error('STL にできない');return{...sk,format:'stl',plate:no,objects:objs.length,bytes:t.length,text:t,watertight:tight};}
    throw new Error('format は 3mf か stl');}});
function kitSteps(){ // 関節の木の根から葉へ。同じ深さの関節は同じ手順
  const kids=new Map();for(const j of assemblyJoints){if(!kids.has(j.parentId))kids.set(j.parentId,[]);kids.get(j.parentId).push(j);}
  const childSet=new Set(assemblyJoints.map(j=>j.childId)),roots=components.filter(c=>!childSet.has(c.id)&&kids.has(c.id)).map(c=>c.id);
  const steps=[];let front=roots,seen=new Set(roots);while(front.length){const js=front.flatMap(id=>kids.get(id)||[]).filter(j=>!seen.has(j.childId));if(!js.length)break;steps.push(js);for(const j of js)seen.add(j.childId);front=js.map(j=>j.childId);}
  return{roots,steps};}
reg({id:'kit.manual',group:'kit',readonly:true,summary:'組み立ての説明書を作る。①パーツ表（番号・名前・色・大きさ）②組み立ての手順（関節の木の根から順に。同じ深さは同じ手順）。各手順に、その手順で付ける部品だけを色つきで描いた図（export.svg_color）と「ピンを差す」などの文 ③可動範囲の表。SVG のページ（A4 横 297×210 の縦横比）と HTML 1枚を返す',
  params:{printer:'kit.plan と同じ',targetHeight:'全体の高さ mm',view:'図の向き（既定 iso）',runner:'true=「ランナーからニッパーで切り取る」の一行を足す',plateInfo:'true=パーツ表に「プレートN」を足す（kit.layout と同じ引数で配置して調べる）'},example:{},
  run(p){const r=kitPlan(p),{roots,steps}=kitSteps(),pages=[],esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    const labelOf=compId=>{const pt=r.byComp.get(compId);return pt?pt.label+' '+pt.name:'?';};
    const page=(title,body)=>'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 297 210" width="1188" height="840"><rect width="297" height="210" fill="#fff"/><text x="12" y="20" font-size="10" font-weight="bold" fill="#111">'+esc(title)+'</text>'+body+'</svg>';
    let y=34,b='';b+='<text x="12" y="'+(y-4)+'" font-size="4.5" fill="#444">番号・名前・大きさ（mm）・数</text>';
    let plOf=null;if(p.plateInfo===true){try{const L=kitLayout(p);plOf=new Map();for(const pl of L.plates)for(const it of pl.items)plOf.set(it.label,pl.no);for(const t of L.tooBig)plOf.set(t,'載らない');for(const t of L.overflow)plOf.set(t,'枚数の上限で入らない');}catch(_){plOf=null;}}
    for(const pt of r.parts){const pn=plOf&&plOf.has(pt.label)?'　プレート'+plOf.get(pt.label):'';b+='<rect x="12" y="'+y+'" width="6" height="6" fill="'+(pt.color||'#b9c2cc')+'" stroke="#333" stroke-width="0.3"/><text x="21" y="'+(y+5)+'" font-size="5" fill="#111">'+esc(pt.label+'　'+pt.name+'　'+pt.size.map(v=>Math.round(v)).join('×')+'　×1'+pn)+'</text>';y+=9;if(y>196)break;}
    if(p.runner===true)b+='<text x="12" y="203" font-size="5" fill="#b00">'+esc('はじめに: ランナーからニッパーで部品を切り取り、ゲート跡をヤスリで整える')+'</text>';
    pages.push(page('パーツ表（'+r.parts.length+' 部品）',b));
    if(KIT_POSE.made&&KIT_POSE.made.chains&&KIT_POSE.made.chains.length){let cy=36,cb='';const lab=n=>{const pt=r.parts.find(x=>x.name===n);return pt?pt.label.replace(/\D/g,''):'?';}; // 数珠（腕・脚の球の連なり）のつなぎ方
      for(const c of KIT_POSE.made.chains){const L=c.names.map(lab);cb+='<text x="12" y="'+cy+'" font-size="6" fill="#111">'+esc(c.short+'は、部品'+L[0]+'〜'+L[L.length-1]+'を根元（'+c.link+'）から順につなげる')+'</text><text x="18" y="'+(cy+8)+'" font-size="5" fill="#444">'+esc(L.join(' → ')+'（球の首を前の球の受けに押し込む）')+'</text>';cy+=20;}
      pages.push(page('腕・脚の球のつなぎ方',cb));}
    const verb=j=>({revolute:'ピンを穴に差し込む',cylindrical:'ピンを穴に差し込む',spherical:'ボールを受けにはめる',prismatic:'レールを溝に差し込む'}[j.type]||'差し込む');
    const used=new Set(roots.map(id=>r.byComp.get(id)?.label).filter(Boolean)),stepParts=[[...used]];
    steps.forEach((js,k)=>{const lbl=js.map(j=>r.byComp.get(j.childId)?.label).filter(Boolean);stepParts.push(lbl);
      const show=js.flatMap(j=>[j.parentId,j.childId]).flatMap(id=>(r.byComp.get(id)?.bodies||[])).map(b=>idxOf(b)).filter(i=>i>=0);
      let img='';try{const s=REG.get('export.svg_color').run({view:p.view||'iso',bodies:show,style:'cel',width:600});if(s&&s.svg){const m=s.svg.match(/viewBox="([^"]+)"/);const inner=s.svg.replace(/^[\s\S]*?<svg[^>]*>/,'').replace(/<\/svg>\s*$/,'');img='<svg x="12" y="28" width="170" height="170" viewBox="'+(m?m[1]:'0 0 100 100')+'" preserveAspectRatio="xMidYMid meet">'+inner+'</svg>';}}catch(_){}
      let t='';let yy=40;for(const j of js){t+='<text x="190" y="'+yy+'" font-size="5" fill="#111">'+esc(labelOf(j.childId)+' を '+labelOf(j.parentId))+'</text><text x="190" y="'+(yy+7)+'" font-size="5" fill="#333">'+esc('に、'+verb(j)+'（'+j.name+'）')+'</text>';yy+=18;}
      pages.push(page('手順 '+(k+1)+'（付ける部品: '+lbl.join('・')+'）',img+t));});
    let tb='',ty=36;for(const j of assemblyJoints){tb+='<text x="12" y="'+ty+'" font-size="5" fill="#111">'+esc(j.name+'（'+j.type+'）: '+j.min+(j.type==='prismatic'?' mm':'°')+' 〜 '+j.max+(j.type==='prismatic'?' mm':'°'))+'</text>';ty+=8;if(ty>200)break;}
    pages.push(page('動く範囲',tb));
    if(p.coupon!==false&&assemblyJoints.some(j=>j.type==='spherical')){const L=['試し刷りの使い方（ボールジョイント）','1. kit.coupon {apply:true} で試験片（隙間×口の比の格子）を作り、kit.layout → kit.export {format:"3mf"} で1枚のプレートに並べて刷る。','2. 台の刻印は「ボール径-隙間×100-口×100」。棒のボールを台へ押し込む。','3. 「押し込めて・抜けにくく・ポーズを保つ」組を選ぶ（固すぎ＝隙間を増やす・口の比を上げる／ゆるい＝逆）。','4. その値を kit.build の fit:{clearance, mouth} に入れて、全部の球関節をその値で作る。'];
      pages.push('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 297 210"><rect width="297" height="210" fill="#fff"/>'+L.map((t,i)=>'<text x="14" y="'+(26+i*16)+'" font-size="'+(i?6:9)+'" fill="#222">'+esc(t)+'</text>').join('')+'</svg>');}
    const html='<!doctype html><meta charset="utf-8"><title>組み立て説明書</title><style>body{margin:0;background:#ddd}svg{display:block;margin:12px auto;background:#fff;width:90vw;height:auto}</style>'+pages.join('\n');
    return{pages:pages.length,size:{w:297,h:210,unit:'mm',ratio:'A4 横'},steps:steps.length,stepParts,parts:r.parts.length,svg:pages,html};}});
// ---- kit.fromPose（第15波）: ポーズの関節（姿勢の骨組み joints[].idxs）から、成分（リンク）と組み立ての関節を作る -------------------
// ポーズの関節 J は「J が動かす体の集まり idxs」を持つ。idxs が真に含まれる一番小さい関節が親。体は、その体を含む一番小さい関節のリンクに入る。どの関節にも入らない体は根（胴）。
// 同じ idxs の関節が2つ以上（肩の前後と左右など）なら1つの球関節にまとめる。可動域: ポーズの関節に min/max があればそれ、無ければ回転 ±defaultRange°（既定 45）・直動 ±10mm。
// 既定は apply:false（何も変えない）。apply:true で component.create / joint.add を使って作る（既に成分があるときは断る）。remove:true で、作った成分と関節だけを消す。
function coreKitPrim(op){ // kit.build の接続部: 中心 c・半径 r の球（OCCT の BRepPrimAPI_MakeSphere）。履歴に載るので undo・作り直しでも同じ形
  if(OCCT&&op.prim==='cone'&&Array.isArray(op.c)&&Array.isArray(op.d)&&op.h>0){ // 円すい台: 底の中心 c・向き d・底の半径 r1・上の半径 r2・高さ h（口の通り道）
    const pt=new OCCT.gp_Pnt_3(+op.c[0],+op.c[1],+op.c[2]),dr=new OCCT.gp_Dir_4(+op.d[0],+op.d[1],+op.d[2]),ax=new OCCT.gp_Ax2_3(pt,dr),mk=new OCCT.BRepPrimAPI_MakeCone_3(ax,Math.max(0,+op.r1),Math.max(0,+op.r2),+op.h);
    try{const sh=mk.Shape();if(sh.IsNull())return false;addOCCTBody(sh,op.label||'円すい');return true;}finally{try{mk.delete();ax.delete();dr.delete();pt.delete();}catch(_){}}}
  if(!OCCT||!Array.isArray(op.c)||!(op.r>0))return false;const pt=new OCCT.gp_Pnt_3(+op.c[0],+op.c[1],+op.c[2]),mk=new OCCT.BRepPrimAPI_MakeSphere_5(pt,+op.r);
  try{const sh=mk.Shape();if(sh.IsNull())return false;addOCCTBody(sh,op.label||'球');return true;}finally{try{mk.delete();pt.delete();}catch(_){}}}
window.CK_KIT_PRIM=coreKitPrim;
const KIT_POSE={made:null};
// 数珠の呼び名: リンクの名前から「右腕」「左脚」のように短く（肩・腕・手→腕、股・脚・足・膝→脚。左右が分かれば頭に付ける）。分からなければ名前の先頭3文字
function kitChainShort(n){const side=/右/.test(n)?'右':/左/.test(n)?'左':'';const limb=/肩|腕|手|肘/.test(n)?'腕':/股|脚|足|膝|腿/.test(n)?'脚':/首/.test(n)?'首':/尾|しっぽ/.test(n)?'尾':'';return limb?side+limb:String(n).slice(0,3);}
// 部品の名前（成分の名前）から、どの数珠の何番目か（1 が根元）
function kitChainOf(name){const m=KIT_POSE.made;if(!m||!m.chains)return null;for(const c of m.chains){const k=c.names.indexOf(name);if(k>=0)return{short:c.short,link:c.link,k:k+1,n:c.names.length};}return null;}
window.__kitBench=(a,b)=>{const R={},T=f=>{const t=performance.now();const v=f();R[f.name||'x']=Math.round(performance.now()-t);return v;}; // 検査用: 引き算の時間の内訳
  let t=performance.now();const op=new OCCT.BRepAlgoAPI_Cut_3(a,b,new OCCT.Message_ProgressRange_1());op.Build(new OCCT.Message_ProgressRange_1());const sh=op.Shape();R.rawCut=Math.round(performance.now()-t);
  t=performance.now();const u=occtUnify(sh);R.unify=Math.round(performance.now()-t);
  t=performance.now();const s1=new OCCT.BRepPrimAPI_MakeSphere_5(new OCCT.gp_Pnt_3(10,15,10),5).Shape(),s2=new OCCT.BRepPrimAPI_MakeSphere_5(new OCCT.gp_Pnt_3(18,15,10),5).Shape();const o2=new OCCT.BRepAlgoAPI_Cut_3(s1,s2,new OCCT.Message_ProgressRange_1());o2.Build(new OCCT.Message_ProgressRange_1());R.primCut=Math.round(performance.now()-t);
  t=performance.now();occtUnify(o2.Shape());R.primUnify=Math.round(performance.now()-t);return R;};
window.__kitPoseAdd=o=>{joints.push(Object.assign({name:'検査の関節',p:[0,0,0],d:[1,0,0],idxs:[],angle:0},o));return joints.length;}; // 検査用: ポーズの関節を1つ足す（--kit-check の数珠の模型）
window.__kitPoseDebugAll=()=>poseJointOrder().filter(j=>j&&Array.isArray(j.idxs)).map(j=>({name:j.name,type:j.type||'hinge',rig:j.rigId===RIG_ID,p:j.p,d:j.d,idxs:j.idxs.slice()})); // 検査用（読むだけ）
window.__kitPoseDebug=()=>poseJointOrder().filter(j=>j&&j.rigId!==RIG_ID&&Array.isArray(j.idxs)).map(j=>({name:j.name,type:j.type||'hinge',p:j.p.map(v=>Math.round(v*10)/10),d:j.d.map(v=>Math.round(v*100)/100),bodies:j.idxs.map(ci=>{const b=bodies.find(x=>x.colorIdx===ci);return b?b.name:ci;})})).filter(j=>/肩|股|腕|脚|肘|膝/.test(j.name)); // 検査用（読むだけ）
function kitPoseGraph(p){
  const rng=Number.isFinite(+p.defaultRange)?Math.max(1,+p.defaultRange):45,issues=[];
  const vis=new Set(bodies.filter(b=>!b.robotHidden).map(b=>b.colorIdx));
  // 表情の関節（目閉じ・口話す など。顔の小部品を入れ替えたり動かしたりするだけ）は、プラモデルの関節にしない。顔の部品は頭に付けたまま（face:'move' で今までどおり関節にする）
  const faceRe=/^(目|口)(閉じ|笑い|ピンチ|話す|困り|開き)/,faceSkipped=[];
  const pj=poseJointOrder().filter(j=>j&&j.rigId!==RIG_ID&&Array.isArray(j.idxs)&&j.idxs.length&&j.type!=='scale').filter(j=>{if(p.face!=='move'&&faceRe.test(String(j.name||''))){faceSkipped.push(j.name);return false;}return true;});
  if(faceSkipped.length)issues.push({kind:'face_fixed',message:'表情の関節（'+faceSkipped.join('・')+'）は関節にせず、顔の部品は頭に付けたままにした'});
  const groups=new Map();for(const j of pj){const ids=[...new Set(j.idxs.filter(i=>vis.has(i)))].sort((a,b)=>a-b);if(!ids.length)continue;const k=ids.join(',');if(!groups.has(k))groups.set(k,{key:k,set:new Set(ids),joints:[]});groups.get(k).joints.push(j);}
  const G=[...groups.values()].sort((a,b)=>b.set.size-a.set.size);
  const sub=(a,b)=>{for(const x of a.set)if(!b.set.has(x))return false;return true;};
  for(const g of G){let par=null;for(const h of G){if(h===g||h.set.size<=g.set.size||!sub(g,h))continue;if(!par||h.set.size<par.set.size)par=h;}g.parent=par;
    for(const h of G){if(h===g||sub(g,h)||sub(h,g))continue;for(const x of g.set)if(h.set.has(x)){issues.push({kind:'pose_overlap',message:'ポーズの関節「'+g.joints[0].name+'」と「'+h.joints[0].name+'」が同じ体を動かすが入れ子でない（小さい方のリンクに入れる）'});break;}}}
  const owner=new Map();for(const i of vis){let best=null;for(const g of G)if(g.set.has(i)&&(!best||g.set.size<best.set.size))best=g;owner.set(i,best);}
  const links=[{key:'root',name:p.rootName||'胴',idxs:[...vis].filter(i=>!owner.get(i)),group:null,parent:null}];const byG=new Map();
  for(const g of G){const idxs=[...g.set].filter(i=>owner.get(i)===g);const L={key:g.key,name:g.joints[0].name,idxs,group:g,parent:null};byG.set(g,L);links.push(L);}
  // 体の無いリンク（同じ動きの関節の間の空きなど）は、子を親へ付け替える
  const linkOf=g=>{while(g&&!byG.get(g).idxs.length)g=g.parent;return g?byG.get(g):links[0];};
  for(const L of links.slice(1)){if(!L.idxs.length){issues.push({kind:'empty_link',message:'ポーズの関節「'+L.name+'」のリンクに体が無い（子は親のリンクに付ける）'});continue;}L.parent=linkOf(L.group.parent);}
  let live=links.filter(L=>L.idxs.length);
  if(!links[0].idxs.length&&live.length){issues.push({kind:'no_root',message:'どの関節にも入らない体（胴）が無い。一番大きいリンクを根にする'});const R=live[0];
    for(const L of live)if(L!==R&&(L.parent===links[0]||!L.parent))L.parent=R;R.parent=null;R.group=null;}
  else for(const L of live)if(L.parent===links[0])L.parent=links[0];
  // 数珠つなぎ（beads。既定 true、beads:false で今までどおり）: 1つのリンクの中に、半径が近い球が3つ以上、中心どうしが接するか重なる間隔（0.3〜1.05×半径の和）で一本に並ぶとき、
  // 球ごとにリンクを分け、隣の球との間に球関節を入れる。回る点は親の側（関節に近い側）の球の中心、軸は親の球→子の球。可動域 ±beadRange°（既定 20）。
  // 球が小さすぎて受けの穴（ボール Ø4＋隙間＋肉厚の最小 6.8 mm）を開けられないときは bead_small を問題点に出す（分けるのはそのまま）
  const beadInfo=[],beadMoves={},beadDrops=[],tailLast=new Map();const fixedLay=!['reduce','keep','pair'].includes(p.beadLayout);const beadRangeOf=()=>Number.isFinite(+p.beadRange)?Math.max(1,+p.beadRange):(p.beadLayout==='reduce'?10:fixedLay?(Number.isFinite(+p.shoulderRange)?+p.shoulderRange:30):20);const tailRangeOf=()=>Number.isFinite(+p.wristRange)?Math.max(1,+p.wristRange):25;
  if(p.beads!==false){const br=Number.isFinite(+p.beadRange)?Math.max(1,+p.beadRange):(p.beadLayout==='reduce'?10:20),V=()=>new THREE.Vector3();
    const sph=ci=>{const b=bodies.find(x=>x.colorIdx===ci);if(!b||!b.mesh||!b.mesh.geometry)return null;let M;try{M=kitMeshOf(b);}catch(_){return null;}const sz=M.bb.getSize(V()),c=M.bb.getCenter(V()),r=(sz.x+sz.y+sz.z)/6;
      if(!(r>0)||Math.max(sz.x,sz.y,sz.z)-Math.min(sz.x,sz.y,sz.z)>0.1*2*r)return null;const T=M.T,step=Math.max(3,Math.floor(T.length/3/600)*3);let bad=0,n=0;
      for(let i=0;i<T.length;i+=step){const d=Math.hypot(T[i]-c.x,T[i+1]-c.y,T[i+2]-c.z);if(Math.abs(d-r)>0.08*r)bad++;n++;}if(!n||bad>n*0.05)return null;return{ci,c,r,name:b.name};};
    for(const L of live.slice()){if(!L.group||L.idxs.length<3)continue;const S=L.idxs.map(sph).filter(Boolean);if(S.length<3)continue;
      const adj=S.map(()=>[]);for(let a=0;a<S.length;a++)for(let b=a+1;b<S.length;b++){const A=S[a],B=S[b],d=A.c.distanceTo(B.c);if(Math.abs(A.r-B.r)<=0.25*Math.max(A.r,B.r)&&d<=1.05*(A.r+B.r)&&d>=0.3*(A.r+B.r)){adj[a].push(b);adj[b].push(a);}}
      const seen=new Set();const jp=new THREE.Vector3().fromArray(L.group.joints[0].p);
      for(let s0=0;s0<S.length;s0++){if(seen.has(s0))continue;const comp=[],st=[s0];seen.add(s0);while(st.length){const x=st.pop();comp.push(x);for(const y of adj[x])if(!seen.has(y)){seen.add(y);st.push(y);}}
        if(comp.length<3)continue; // 並べ方: 関節の点に一番近い球から、まだ通っていない一番近い隣の球へ順にたどる（間隔の近い球が2つ先とも接していてもよい）
        let cur=comp.slice().sort((a,b)=>S[a].c.distanceTo(jp)-S[b].c.distanceTo(jp))[0];const path=[cur],used=new Set([cur]);
        while(true){const nx=adj[cur].filter(y=>!used.has(y)).sort((a,b)=>S[a].c.distanceTo(S[cur].c)-S[b].c.distanceTo(S[cur].c))[0];if(nx===undefined)break;path.push(nx);used.add(nx);cur=nx;}
        let ok=path.length===comp.length;for(let k=1;ok&&k<path.length-1;k++){const u=S[path[k]].c.clone().sub(S[path[k-1]].c),w=S[path[k+1]].c.clone().sub(S[path[k]].c);if(u.dot(w)<=0)ok=false;} // 折り返さない（一列）
        if(!ok)continue;let B=path.map(i=>S[i]);const nOrig=B.length;
        // 長さを保って玉を減らす（beadLayout:'keep' で今までどおり全部残す）: 最初と最後の玉の位置は変えず、中心を通る折れ線を弧長で等分して n 個にする。間隔 ≧ 玉の半径＋ボールの半径＋隙間×2＋肉（sMin）
        const v2=p.beadLayout!=='keep',cl0=Number.isFinite(+p.clearance)?+p.clearance:0.2,wl0=Number.isFinite(+p.wall)?+p.wall:1.2;
        const lay=p.beadLayout==='reduce'?'reduce':p.beadLayout==='keep'?'keep':p.beadLayout==='pair'?'pair':'fixed'; // 既定 fixed（第22波）: 玉は元のカーブのまま1つの部品。動くのは肩・股と手首・足首だけ
        if(v2&&lay==='reduce'){const R0=B.reduce((a,x)=>a+x.r,0)/B.length,rbF=(Number.isFinite(+p.beadBall)?Math.max(1.6,+p.beadBall):2.4)/2,wF=Number.isFinite(+p.beadWall)?Math.max(0.6,+p.beadWall):1.0,sMin=Number.isFinite(+p.beadGap)?2*R0+ +p.beadGap:R0+cl0+rbF+cl0+wF; /* 間隔の下限: 子の玉の受け（ボール＋隙間）の下に、孫の皿（半径 R+c）まで肉 w が残る。玉は重なって連なる（beadGap を渡すと表面どうしの隙間で決める） */let Lc=0;for(let k=1;k<B.length;k++)Lc+=B[k].c.distanceTo(B[k-1].c);
          const n=Math.min(B.length,Math.max(2,Math.floor(Lc/sMin)+1));
          if(n<B.length){const cum=[0];for(let k=1;k<B.length;k++)cum.push(cum[k-1]+B[k].c.distanceTo(B[k-1].c));
            const at=u=>{let k=1;while(k<B.length-1&&cum[k]<u)k++;const t=(u-cum[k-1])/Math.max(1e-9,cum[k]-cum[k-1]);return B[k-1].c.clone().lerp(B[k].c,Math.min(1,Math.max(0,t)));};
            const mids=B.slice(1,-1),usedM=new Set(),NB=[B[0]];
            for(let k=1;k<n-1;k++){const tp=at(Lc*k/(n-1));let bi=-1,bd=Infinity;mids.forEach((m,i)=>{if(usedM.has(i))return;const d=m.c.distanceTo(tp);if(d<bd){bd=d;bi=i;}});usedM.add(bi);const m=mids[bi];
              const dl=tp.clone().sub(m.c);if(dl.length()>1e-6)beadMoves[m.ci]=dl.toArray();NB.push({...m,c:tp});}
            NB.push(B[B.length-1]);mids.forEach((m,i)=>{if(!usedM.has(i))beadDrops.push(m.ci);});B=NB;}}
        // 組（第21波・既定）: 玉は元の数・元の位置のまま、根元から every 個ずつ1つの部品（リンク）にまとめ、組と組の間にだけ関節を入れる（beadEvery 既定 2。1=玉ごと）。
        // 端数が出たら最後の組に足す（6 個・2 個おき → (1,2)(3,4)(5,6)。7 個なら最後が 3 個）。最後の組は手・足と1つの部品になるので、長くても動きに困らない
        const every=lay==='fixed'?B.length:lay==='pair'?Math.max(1,Math.round(Number.isFinite(+p.beadEvery)?+p.beadEvery:2)):1,G=[];for(let k=0;k<B.length;k+=every)G.push(B.slice(k,k+every).map((_,i)=>k+i));
        if(G.length>1&&G[G.length-1].length<every){const tail=G.pop();G[G.length-1]=G[G.length-1].concat(tail);}
        const inG0=new Set(G[0].map(k=>B[k].ci)),dropped=new Set(beadDrops);L.idxs=L.idxs.filter(i=>!B.some(x=>x.ci===i&&!inG0.has(i))&&!dropped.has(i));const made=[L],beadLink=[];G[0].forEach(k=>{beadLink[k]=L;});
        if(v2&&lay==='pair'&&every===1){const R0=B.reduce((a,x)=>a+x.r,0)/B.length,need=R0+cl0+(Number.isFinite(+p.beadBall)?+p.beadBall:2.4)/2+cl0+(Number.isFinite(+p.beadWall)?+p.beadWall:1.0);for(let k=1;k<B.length;k++){const d0=B[k].c.distanceTo(B[k-1].c);if(d0<need-0.01){issues.push({kind:'bead_gap',link:L.name,message:'「'+L.name+'」の玉'+k+'と玉'+(k+1)+'の間隔 '+round(d0,2)+' mm は、玉ごとに関節を入れるのに必要な '+round(need,2)+' mm より狭い（beadEvery:2 で2個ずつまとめる）'});break;}}}
        for(let g=1;g<G.length;g++){const pr=B[G[g-1][G[g-1].length-1]],me=B[G[g][0]],d=me.c.clone().sub(pr.c).normalize(),k=G[g][0];
          const NL={key:L.key+'#'+k,name:L.name+'の球'+(k+1),idxs:G[g].map(i=>B[i].ci),parent:made[g-1],group:{joints:[{name:L.name+' 球'+k+'-'+(k+1),type:'bead',bead:{rp:round(pr.r,4),rc:round(me.r,4),cc:me.c.toArray().map(v=>round(v,4)),...(v2?{pc:pr.c.toArray().map(v=>round(v,4)),v:2}:{})},p:(v2?me.c:pr.c).toArray().map(v=>round(v,4)),d:d.toArray().map(v=>round(v,5)),min:-br,max:br}]}};made.push(NL);live.push(NL);G[g].forEach(i=>{beadLink[i]=NL;});}
        for(const C of live)if(C.parent===L&&!made.includes(C)&&C.group){const cp=new THREE.Vector3().fromArray(C.group.joints[0].p);let best=L,bd=Infinity;B.forEach((x,k)=>{const dd=x.c.distanceTo(cp);if(dd<bd){bd=dd;best=beadLink[k];}});C.parent=best;}
        if(v2){const V3=THREE.Vector3,brd=beadRangeOf(); // 肩・股（頭）と手首・足首（尾）も、親の側からボールと首が生える形にする。回る点は子の玉の中心（頭）／最後の玉の外側（尾）
          const g0=L.group.joints[0];if(g0&&g0.type!=='slide'&&g0.type!=='prismatic'&&g0.p){const op=new V3().fromArray(g0.p);if(op.distanceTo(B[0].c)>0.5&&op.distanceTo(B[0].c)<2.5*B[0].r){
            L.group={...L.group,joints:[{...g0,bead:{rp:99,rc:round(B[0].r,4),cc:B[0].c.toArray().map(v=>round(v,4)),pc:op.toArray().map(v=>round(v,4)),v:2,head:true,...(B[1]?{c2:B[1].c.toArray().map(v=>round(v,4)),r2:round(B[1].r,4)}:{})},min:-brd,max:brd},...L.group.joints.slice(1)]};L.pivot=B[0].c.toArray().map(v=>round(v,4));}}
          const lastL=made[made.length-1],lb=B[B.length-1],pb=B[B.length-2];const dir=lb.c.clone().sub(pb.c).normalize();
          tailLast.set(lastL,{lb,dir,brd});}
        const dia=round(2*B[0].r,3);if(dia<6.8)issues.push({kind:'bead_small',link:L.name,dia,message:'「'+L.name+'」の数珠の球（Ø'+dia+' mm）は小さすぎて、ボール関節の受けを開けられない（Ø6.8 mm 以上が要る。縮尺を大きくするか、球を大きくする）'});
        beadInfo.push({link:L.name,beads:B.length,original:nOrig,dia,bodies:B.map(x=>x.name),links:G.length,groups:G.map(g=>g.length),layout:lay,moved:B.filter(x=>beadMoves[x.ci]).length,joints:G.length-1,names:made.map(x=>x.name)});}}}
  // つながりの確かめ（connect。既定 true、connect:false で今までどおり）: ポーズの木の親と、体どうしが離れている（> connectTol mm、既定 0.5）リンクは、
  // 自分の子孫でないリンクのうち体が一番近い（接する）ものへ付け替える。回る点が、つながる所（一番近い2点の中点）から離れていれば、そこへ動かす
  const reparented=[],props=[];
  // 小物（props。既定 auto）: どのポーズの関節も動かさない根の体（机・椅子など）に、根の直接の子の関節の点がどれも触れていなければ、プラモデルの部品から外す（props:'keep' で残す）
  if(p.props!=='keep'&&p.connect!==false&&links[0].idxs.length){const R0=links[0],kids=live.filter(L=>L.parent===R0&&L.group);
    const rb=R0.idxs.map(ci=>bodies.find(x=>x.colorIdx===ci)).filter(b=>b&&b.mesh&&b.mesh.geometry).map(b=>({b,bb:kitMeshOf(b).bb.clone()}));
    const lsz=L=>{const bb=new THREE.Box3();for(const ci of L.idxs){const b=bodies.find(x=>x.colorIdx===ci);if(b&&b.mesh&&b.mesh.geometry)bb.union(kitMeshOf(b).bb);}const v=bb.isEmpty()?new THREE.Vector3():bb.getSize(new THREE.Vector3());return [v.x,v.y,v.z].sort((a,b)=>a-b)[1];}; // 真ん中の寸法
    // 子の関節の点が、根の体の箱（子のリンクの大きさの半分まで広げる）に入れば、根はつながっている（小物ではない）
    const touched=kids.some(L=>{const pv=new THREE.Vector3().fromArray(L.group.joints[0].p),mg=Math.max(2,0.5*lsz(L));return rb.some(x=>x.bb.clone().expandByScalar(mg).containsPoint(pv));});
    if(kids.length&&!touched&&live.includes(R0)){for(const x of rb)props.push(x.b.name);live=live.filter(L=>L!==R0);const NR=kids.slice().sort((a,b)=>b.idxs.length-a.idxs.length)[0];NR.parent=null;NR.group=null;for(const L of kids)if(L!==NR)L.parent=NR;
      issues.push({kind:'props',bodies:props.length,message:'根の体 '+props.length+' 個（'+props.slice(0,3).join('・')+(props.length>3?' ほか':'')+'）はどの関節にもつながらない小物なので部品から外した。新しい根は「'+NR.name+'」（props:\'keep\' で残す）'});}}
  // 伸び縮みだけのリンク（関節が全部 slide: 腰伸縮・胴伸縮・肩前出し など。ポーズで体を伸ばして見せるだけ）は、プラモデルの関節にしない（stretch:'move' で今までどおり）。
  // 体は、同じ点で回る別のリンク（入れ子でないもの。胴伸縮→腰前屈）へ、無ければ親のリンクへまとめる。これで胴は腰前屈の球関節で腰とつながり、腕も胴と一緒に動く（第23波 2026-12-20）
  if(p.stretch!=='move'){const merged=[],nearP=(a,b)=>a&&b&&Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2])<0.5,sub=(A,B)=>{for(const x of A)if(!B.has(x))return false;return true;};
    const descOf=L=>{const out=new Set([L]);let grew=true;while(grew){grew=false;for(const x of live)if(x.parent&&out.has(x.parent)&&!out.has(x)){out.add(x);grew=true;}}return out;};
    let again=true;while(again){again=false;for(const L of live){if(!L.group||!L.parent)continue;const js=L.group.joints||[];if(!js.length||!js.every(j=>j.type==='slide'))continue;
      const ds=descOf(L);let T=null;for(const H of live){if(ds.has(H)||!H.group||!(H.group.joints||[]).length||H.group.joints.every(j=>j.type==='slide'))continue;if(!nearP(H.group.joints[0].p,js[0].p))continue;if(H.group.set&&L.group.set&&sub(H.group.set,L.group.set))continue;if(!T||H.idxs.length>T.idxs.length)T=H;}
      if(!T)T=L.parent;T.idxs.push(...L.idxs);for(const C of live)if(C.parent===L)C.parent=T;merged.push(L.name+'→'+T.name);live=live.filter(x=>x!==L);again=true;break;}}
    if(merged.length)issues.push({kind:'stretch_fixed',message:'伸び縮みだけの関節（'+merged.join('・')+'）は関節にせず、体を同じ点で回る関節か親の部品にまとめた（stretch:\'move\' で今までどおり）'});}
  if(p.connect!==false){const tolC=Number.isFinite(+p.connectTol)?Math.max(0,+p.connectTol):0.5,V=()=>new THREE.Vector3();
    const LV=new Map(),LB=new Map();for(const L of live){const P=[],bb=new THREE.Box3();for(const ci of L.idxs){const b=bodies.find(x=>x.colorIdx===ci);if(!b||!b.mesh||!b.mesh.geometry)continue;let M;try{M=kitMeshOf(b);}catch(_){continue;}
      bb.union(M.bb);const T=M.T,step=Math.max(3,Math.floor(T.length/3/500)*3);for(let i=0;i<T.length;i+=step)P.push(T[i],T[i+1],T[i+2]);}LV.set(L,P);LB.set(L,bb);}
    const near=(A,B)=>{const a=LB.get(A),b=LB.get(B);if(a.isEmpty()||b.isEmpty())return{d:Infinity};const gx=Math.max(0,a.min.x-b.max.x,b.min.x-a.max.x),gy=Math.max(0,a.min.y-b.max.y,b.min.y-a.max.y),gz=Math.max(0,a.min.z-b.max.z,b.min.z-a.max.z);
      if(Math.hypot(gx,gy,gz)>tolC+1)return{d:Infinity};
      const ba=A.idxs.map(ci=>bodies.find(x=>x.colorIdx===ci)).filter(b=>b&&b.mesh&&b.mesh.geometry),bb2=B.idxs.map(ci=>bodies.find(x=>x.colorIdx===ci)).filter(b=>b&&b.mesh&&b.mesh.geometry);
      for(const x of ba)for(const y of bb2){let o=null;try{const X=kitMeshOf(x).bb,Y=kitMeshOf(y).bb;if(!X.intersectsBox(Y))continue;o=kitMeshOverlap(x,y,null,null,10);}catch(_){}if(o&&o.hits>=2){ /* 1点だけの当たりは光線が辺をかすめた誤りのことがあるので2点以上 */const ob=kitMeshOf(x).bb.clone().intersect(kitMeshOf(y).bb);return{d:0,mid:ob.getCenter(new THREE.Vector3()).toArray()};}}
      // 片方の頂点がもう片方の内側に入っていれば接している（大きな平らな面は頂点が少ないので、頂点どうしの距離だけでは測れない）
      for(const x of ba){const MX=kitMeshOf(x);for(const y of bb2){const MY=kitMeshOf(y);if(!MX.bb.clone().expandByScalar(tolC).intersectsBox(MY.bb))continue;
        for(const[P,Q]of[[MX,MY],[MY,MX]]){const T=P.T,st=Math.max(3,Math.floor(T.length/3/800)*3);for(let i=0;i<T.length;i+=st)if(kitInside(Q,T[i],T[i+1],T[i+2]))return{d:0,mid:[T[i],T[i+1],T[i+2]]};}}}
      const pa=LV.get(A),pb=LV.get(B);let best=Infinity,bi=0,bk=0;for(let i=0;i<pa.length;i+=3)for(let k=0;k<pb.length;k+=3){const d=(pa[i]-pb[k])**2+(pa[i+1]-pb[k+1])**2+(pa[i+2]-pb[k+2])**2;if(d<best){best=d;bi=i;bk=k;}}
      return{d:Math.sqrt(best),mid:[(pa[bi]+pb[bk])/2,(pa[bi+1]+pb[bk+1])/2,(pa[bi+2]+pb[bk+2])/2]};};
    // 点で測るので、重なっている2つも「近い点どうし」で 0 に近くなる。体どうしの間がサンプルの間隔より小さければつながっているとみなす
    const desc=L=>{const out=new Set([L]);let grew=true;while(grew){grew=false;for(const x of live)if(x.parent&&out.has(x.parent)&&!out.has(x)){out.add(x);grew=true;}}return out;};
    for(const L of live){if(!L.parent||!L.group)continue;if(L.group.joints.some(j=>j.bead&&j.bead.v===2))continue;const cur=near(L,L.parent);let tgt=L.parent,info=cur;
      if(!(cur.d<=tolC+0.6)){const ds=desc(L),sib=desc(L.parent),anc=new Set();for(let a=L.parent;a;a=a.parent)anc.add(a);let best=null;
        // 探す順: ① 元の親の子孫（数珠の先の球・兄弟）② 祖先 ③ そのほか。同じ順位の中では一番近いもの
        const depth=C=>{let k=0;for(let a=C;a&&a.parent;a=a.parent)k++;return k;}; // 同じ順位・同じ近さなら木の深い方（数珠の先の球）
        for(const C of live){if(ds.has(C))continue;const rank=sib.has(C)&&C!==L.parent?0:anc.has(C)?1:2;const r=near(L,C);if(!(r.d<=tolC+0.6))continue;const dp=depth(C);
          if(!best||rank<best.rank||(rank===best.rank&&(r.d<best.r.d-0.05||(Math.abs(r.d-best.r.d)<=0.05&&dp>best.dp))))best={C,r,rank,dp};}
        if(best){reparented.push({link:L.name,from:L.parent.name,to:best.C.name,gapBefore:cur.d===Infinity?null:round(cur.d,2),gapAfter:round(best.r.d,2)});tgt=best.C;info=best.r;L.parent=tgt;}
        else issues.push({kind:'apart',link:L.name,message:'「'+L.name+'」はどの部品とも接していない（つなぐ所が無い）'});}
      if(info.mid){const j0=L.group.joints.find(j=>j.type!=='slide'&&j.type!=='prismatic')||L.group.joints[0],pp=new THREE.Vector3().fromArray(j0.p),m=new THREE.Vector3().fromArray(info.mid);
        if(pp.distanceTo(m)>Math.max(5,0.3*LB.get(L).getSize(V()).length())){L.pivot=info.mid.map(v=>round(v,3));}
      // 手首・足首: fixed（既定）は、回る点＝最後の玉の中心。手（足）を玉の中心・半径 R+c の球でえぐり、手から短い首とボールを玉の中心へ出し、受けは玉の中に掘る（手首ブロックが薄くても受けが入る）。
      // pair / reduce は、最後の玉と手（足）を1つの部品にまとめ、手首の曲げは1つ前の玉との球関節で兼ねる（bead_tail_merged）
      {const TI=tailLast.get(L.parent);if(TI&&p.beadLayout!=='keep'&&!L.group.joints.some(j=>j.bead)){const jAll=L.group.joints,rotJ=jAll.filter(j=>j.type!=='slide'&&j.type!=='prismatic');const j0t=rotJ[0]||jAll[0];const pcur=new THREE.Vector3().fromArray(L.pivot||j0t.p);
        if(pcur.distanceTo(TI.lb.c)<=1.2*TI.lb.r){if(fixedLay){const hb=new THREE.Box3();for(const ci of L.idxs){const bb=bodies.find(x=>x.colorIdx===ci);if(bb&&bb.mesh&&bb.mesh.geometry)hb.union(kitMeshOf(bb).bb);}const hc=hb.isEmpty()?TI.lb.c.clone().addScaledVector(TI.dir,TI.lb.r):hb.getCenter(new THREE.Vector3());const tr=tailRangeOf();
            L.group={...L.group,joints:[{...j0t,type:'bead',bead:{rp:round(TI.lb.r,4),rc:round(TI.lb.r,4),cc:TI.lb.c.toArray().map(v=>round(v,4)),pc:hc.toArray().map(v=>round(v,4)),v:2,tail:true},min:-tr,max:tr}]};L.pivot=TI.lb.c.toArray().map(v=>round(v,4));}
          else{const T0=L.parent;T0.idxs=T0.idxs.concat(L.idxs);for(const C2 of live)if(C2.parent===L)C2.parent=T0;L.merged=T0;issues.push({kind:'bead_tail_merged',link:L.name,into:T0.name,message:'「'+L.name+'」は最後の玉「'+T0.name+'」と1つの部品にした（手首・足首の曲げは、その玉の受けの球関節で兼ねる）'});}}}}
    }}}
  live=live.filter(L=>!L.merged);
  // 関節を選ぶ（joints。既定 'main'＝首・腰前屈・肩振り（左右）・股（左右）の6つだけ。'all'＝今までどおり全部。正規表現の文字列の配列も可）。選ばれなかった関節のリンクは、体ごと親の部品にまとめる（動かない）。第24波
  const fixedJoints=[];{const jsel=p.joints===undefined?'main':p.joints;if(jsel!=='all'){const reL=jsel==='main'?[/^(腰前屈|首回転|右肩振り|左肩振り|右股|左股)/]:(Array.isArray(jsel)?jsel:[jsel]).map(s=>s instanceof RegExp?s:new RegExp(String(s)));
    const keep=L=>{const n=(L.group&&L.group.joints&&L.group.joints[0]&&L.group.joints[0].name)||L.name;return reL.some(r=>r.test(n))||reL.some(r=>r.test(L.name));};
    let again=true;while(again){again=false;for(const L of live){if(!L.group||!L.parent||L.merged||keep(L))continue;const T=L.parent;T.idxs=T.idxs.concat(L.idxs);for(const C of live)if(C.parent===L)C.parent=T;L.merged=T;fixedJoints.push(L.name+'→'+T.name);again=true;}
      live=live.filter(L=>!L.merged);}
    if(fixedJoints.length)issues.push({kind:'joints_fixed',message:'関節にしなかった関節 '+fixedJoints.length+' 個（'+fixedJoints.join('・')+'）は、体を親の部品にまとめた（joints:\'all\' で今までどおり全部を関節にする）'});}}
  const tmap={slide:'prismatic',prismatic:'prismatic',bead:'spherical'},jout=[];
  for(const L of live){if(!L.group)continue;const jsAll=L.group.joints,rot=jsAll.filter(j=>j.type!=='slide'&&j.type!=='prismatic'),js=rot.length&&jsAll.length>rot.length?rot:jsAll,j0=js[0]; // 伸縮（直動）と回転が同じ体を動かすときは、回転だけを使う（プリントで動かせるのは回転）
    const type=js.length>=2?'spherical':(tmap[j0.type]||'revolute');
    const fin=v=>Number.isFinite(+v);let min=fin(j0.min)?+j0.min:null,max=fin(j0.max)?+j0.max:null;
    if(min===null||max===null){const r=type==='prismatic'?10:rng;min=-r;max=r;}
    if(j0.bead&&j0.bead.v===2){min=+j0.min;max=+j0.max;}else if(type==='spherical'){const r=Math.max(...js.map(j=>fin(j.min)&&fin(j.max)?Math.max(Math.abs(+j.min),Math.abs(+j.max)):Math.min(rng,Number.isFinite(+p.ballRange)?+p.ballRange:30)));min=-r;max=r;} // 球関節の既定は ±30°（ballRange）。ボールと受けの口が首を通せる傾き
    jout.push({name:jsAll[0].name,type,...(j0.bead?{bead:j0.bead}:{}),parent:L.parent?L.parent.name:null,child:L.name,p:(L.pivot||j0.p).slice(),...(L.pivot?{pivotMoved:true}:{}),d:j0.d.slice(),min:round(min,3),max:round(max,3),from:jsAll.map(j=>j.name),limits:j0.bead?'数珠の球（±beadRange°）':fin(j0.min)&&fin(j0.max)?'ポーズの関節の限界':'既定'});}
  return{links:live,joints:jout,issues,poseJoints:pj.length,beadChains:beadInfo,reparented,props,beadMoves,beadDrops,fixedJoints};}
reg({id:'kit.fromPose',group:'kit',summary:'ポーズの関節（ロボットの姿勢の骨組み）から、kit.plan / kit.build / kit.verify が使う「成分（リンク）と組み立ての関節」を作る。apply:false（既定）は変換の案だけを返して何も変えない。apply:true で作る（成分がもうあるときは断る）。remove:true で、ここで作った成分と関節だけを消す。同じ体の集まりを動かす関節が2つ以上なら球関節にまとめる。可動域はポーズの関節の限界、無ければ ±defaultRange°',
  params:{apply:'true=成分と関節を作る（既定 false）',joints:'main（既定）=首・腰前屈・肩振り（左右）・股（左右）の6つだけ関節にし、ほかの関節（肩前出し・肘・膝・手首・足首・手開閉・つま先・アンテナ・ゼンマイ）は体を親の部品にまとめる / all=今までどおり全部 / 関節名の正規表現の配列（例 ["首","腰前屈","肩振り","股"]）',beads:'false=数珠つなぎの球を分けない（既定 true: 一列に並ぶ球を球ごとのリンクと球関節にする）',beadRange:'数珠の球関節の可動域 ±°（既定 20）',connect:'false=体どうしが離れたリンクを付け替えない（既定 true: 一番近く接するリンクへ付け替え、回る点をつながる所へ）',connectTol:'接するとみなす隙間 mm（既定 0.5）',props:'keep=どの関節にもつながらない根の小物（机・椅子など）も部品に残す（既定: 外す）',face:'move=表情の関節（目閉じ・口話す など）も関節にする（既定: 顔の部品は頭に付けたまま）',stretch:'move=伸び縮みだけの関節（腰伸縮・胴伸縮・肩前出し など）も関節にする（既定: 関節にせず、胴は腰前屈の球関節で腰とつなぐ）',bendAxis:'球関節の第1の値で曲げる軸（既定 [-1,0,0]=前後。正の値で前へ。auto=今までどおり d から決める）',remove:'true=ここで作った成分と関節を消す',defaultRange:'限界の無い回転の関節の可動域 ±°（既定 45）',rootName:'根のリンクの名前（既定 胴）'},example:{apply:false},
  run(p){const t0=performance.now();
    if(p.remove===true){const m=KIT_POSE.made;if(!m)throw new Error('kit.fromPose で作った成分が無い');const js=new Set(m.joints),cs=new Set(m.comps);
      for(let i=assemblyJoints.length-1;i>=0;i--)if(js.has(assemblyJoints[i].id))assemblyJoints.splice(i,1);for(let i=components.length-1;i>=0;i--)if(cs.has(components[i].id))components.splice(i,1);
      for(const ci of m.props||[]){const b=bodies.find(x=>x.colorIdx===ci);if(b)delete b.kitProp;}for(const ci of m.drops||[]){const b=bodies.find(x=>x.colorIdx===ci);if(b){delete b.kitProp;delete b.kitDrop;b.mesh.visible=!b.robotHidden;}}KIT_POSE.made=null;applyAssemblyToBodies();return{removed:{components:cs.size,joints:js.size}};}
    const g=kitPoseGraph(p);if(!g.joints.length)throw new Error('ポーズの関節が無い（変換できるものが無い）');
    const sum={poseJoints:g.poseJoints,beadChains:g.beadChains,reparented:g.reparented,props:g.props,fixedJoints:g.fixedJoints,links:g.links.map(L=>({name:L.name,bodies:L.idxs.length,parent:L.parent?L.parent.name:null})),joints:g.joints,issues:g.issues,linkCount:g.links.length,jointCount:g.joints.length};
    if(p.apply!==true)return{apply:false,...sum,ms:round(performance.now()-t0,1)};
    if(components.length||assemblyJoints.length)throw new Error('もう成分か組み立ての関節がある（kit.fromPose は成分の無い模型だけに使う）');
    const made={comps:[],joints:[],stdFit:(p.joints===undefined||p.joints==='main'||Array.isArray(p.joints))&&p.stdFit!==false},cname=new Map();const used=new Set();
    const uniq=n=>{let s=n,k=2;while(used.has(s))s=n+'_'+(k++);used.add(s);return s;};
    const order=[];const seen=new Set();const visit=L=>{if(seen.has(L))return;if(L.parent)visit(L.parent);seen.add(L);order.push(L);};g.links.forEach(visit);
    for(const L of order){const nm=uniq(L.name);const r=REG.get('component.create').run({name:nm,bodies:L.idxs.map(i=>idxOf(bodies.find(b=>b.colorIdx===i))),parent:L.parent?cname.get(L.parent):undefined});cname.set(L,nm);made.comps.push(r.id);}
    for(const j of g.joints){const L=order.find(x=>x.group&&x.group.joints[0].name===j.from[0]);if(!L||!L.parent)continue;const par=cname.get(L.parent);
      const r=REG.get('joint.add').run({name:uniq('関節 '+j.name),type:j.type,parent:par,child:cname.get(L),p:j.p,d:j.d,min:j.min,max:j.max});const J=assemblyJoints[assemblyJoints.length-1];made.joints.push(J.id);
      if(J.type==='spherical'&&p.bendAxis!=='auto'){J.u=Array.isArray(p.bendAxis)&&p.bendAxis.length===3?p.bendAxis.map(Number):[-1,0,0];} // 球関節の第1の値（value）を「前後に曲げる」にする（左右で同じ向き。value2=左右・value3=ねじり）。bendAxis:'auto' で今までどおり
      if(j.bead){made.beads=made.beads||{};made.beads[J.id]=j.bead;}} // 数珠の球関節: kit.build がこの球の半径で受けとボールを作る（実行中だけ。保存はしない）
    for(const nm of g.props||[]){const b=bodies.find(x=>x.name===nm);if(b){b.kitProp=true;made.props=(made.props||[]).concat(b.colorIdx);}}
    made.beadMoves=g.beadMoves||{};made.drops=[];for(const ci of g.beadDrops||[]){const b=bodies.find(x=>x.colorIdx===ci);if(b){b.kitProp=true;b.kitDrop=true;b.mesh.visible=false;made.drops.push(ci);}} // 減らした玉の元の体: 部品にしない・隠す（remove で戻す）
    made.chains=(g.beadChains||[]).map(c=>{const n=c.links||c.beads,names=c.names||[c.link].concat(Array.from({length:n-1},(_,k)=>c.link+'の球'+(k+2)));return{link:c.link,names,short:kitChainShort(c.link)};});
    KIT_POSE.made=made;return{apply:true,...sum,components:made.comps.length,jointsAdded:made.joints.length,ms:round(performance.now()-t0,1),undo:'kit.fromPose {remove:true} で、作った成分と関節だけを消す'};}});
// ---- kit.coupon（第24波）: ボールジョイントの試し刷り。隙間×口の比の格子で、「受けの付いた台」と「ボールの付いた棒」の2部品ずつ。台に値の刻印（D-隙間×100-口×100）。
// 刷って、押し込めて・抜けにくく・ポーズを保つ組を選び、その値を kit.build の fit:{clearance,mouth} に入れる。2つの D: 肩・股（既定 7）と首（既定 10）
async function kitCouponMake(p){
  const Ds=Array.isArray(p.diameters)&&p.diameters.length?p.diameters.map(Number):[7,10],Cs=Array.isArray(p.clearances)&&p.clearances.length?p.clearances.map(Number):[0.05,0.10,0.15,0.20],Ms=Array.isArray(p.mouths)&&p.mouths.length?p.mouths.map(Number):[0.84,0.86,0.88];
  let m_err=null;const f0=kitFitOf(p),wall=f0.wall,gapB=3,made=[];let y=0;const t0=performance.now();
  const b0=BULKGEN,d0=DEFER_CAD_DETAILS;BULKGEN=true;DEFER_CAD_DETAILS=true;
  try{for(const D of Ds){let rowMaxY=0;
    for(let mi=0;mi<Ms.length;mi++){let x=0;const rowH=2*(D/2+0.2+wall)+gapB+2;
      for(let ci=0;ci<Cs.length;ci++){const c=Cs[ci],mo=Ms[mi],F=kitBallFit(D,{fit:{clearance:c,mouth:mo,wall}}),rs=F.rs,side=2*(rs+wall),zc=rs+wall,H=zc+F.h0,pl=1.2,PW=side+4,pitch=PW+10+gapB;
        const x0=x+PW/2,y0=y+rowH/2,tag=D+'-'+Math.round(c*100)+'-'+Math.round(mo*100);
        try{ // 台: 薄い板＋受けの箱。受けの球を引き、スリット2本（十字）
          let plate=await kitPoly([x0,y0,0],[0,0,1],0,pl,[[-PW/2,-side/2-6],[PW/2,-side/2-6],[PW/2,side/2+2],[-PW/2,side/2+2]]);
          let emb=true;{const pc=plate.colorIdx;try{try{if(plate._cadDetailsDeferred)ensureBodyCadDetails(plate);}catch(_){}const nb0=bodies.length;await kitRun('feature.emboss',{body:idxOf(plate),point:[x0,y0-side/2-3.5,pl],text:tag,size:1.6,height:0.4});plate=bodies.find(b=>b.colorIdx===pc)||bodies[bodies.length-1];}catch(e){emb=false;m_err=String(e&&e.message||e).slice(0,100);plate=bodies.find(b=>b.colorIdx===pc)||plate;}}
          const box=await kitPoly([x0,y0,0],[0,0,1],0,H,[[-side/2,-side/2],[side/2,-side/2],[side/2,side/2],[-side/2,side/2]]);
          let sock=await kitBool('union',plate,box);
          const ball=await kitBall([x0,y0,zc],[0,0,1],rs);sock=await kitBool('subtract',sock,ball);
          for(const n of [[1,0,0],[0,1,0]]){const sl=await kitSlab([x0,y0,zc],n,[0,0,1],side+1,H-zc+0.5,F.slitW);sock=await kitBool('subtract',sock,sl);}
          sock=bodies.find(b=>b.colorIdx===sock.colorIdx)||sock;
          // 棒: 円板＋首＋ボール。首は規格の太さ。長さは受けの深さ＋余裕
          const disc=await kitCyl([x0,y0+side/2+8,0],[0,0,1],3.2,0,1.0);
          const neckLen=Math.max(6,F.D*0.9);const neck=await kitCyl([x0,y0+side/2+8,0],[0,0,1],F.nr,0.9,neckLen);
          let rod=await kitBool('union',disc,neck);const bl=await kitBall([x0,y0+side/2+8,0.9+neckLen],[0,0,1],F.D/2);rod=await kitBool('union',rod,bl);rod=bodies.find(b=>b.colorIdx===rod.colorIdx)||rod;
          made.push({tag,D,clearance:c,mouth:mo,mouthDia:F.mouth,socket:F.socket,neck:F.neck,maxTilt_deg:F.maxTilt_deg,slitW:F.slitW,socketBody:sock.colorIdx,rodBody:rod.colorIdx,at:[round(x0,3),round(y0,3)],engraved:emb,...(emb?{}:{embossError:m_err})});
        }catch(e){made.push({tag,D,clearance:c,mouth:mo,failed:String(e&&e.message||e).slice(0,160)});}
        x+=pitch;rowMaxY=Math.max(rowMaxY,rowH);}
      y+=rowH+gapB+8;}
    y+=6;}}
  finally{BULKGEN=b0;DEFER_CAD_DETAILS=d0;for(const m of made){if(m.failed)continue;const nm='D'+m.D+' c'+m.clearance.toFixed(2)+' m'+m.mouth.toFixed(2);for(const[ci,kind]of[[m.socketBody,'台'],[m.rodBody,'棒']]){const b=kitByIdx(ci);if(!b)continue;const lb=kind+' '+nm;b.name=lb;KIT.state.parts.push({label:lb,colorIdx:ci,compId:null,src:'試し刷り'});}m.name=nm;}if(!b0){try{refreshHistory();refreshBodySource();}catch(_){}try{window.CK_PAINT&&window.CK_PAINT.refreshAll();}catch(_){}}}
  return{specimens:made,count:made.length,parts:made.filter(m=>!m.failed).length*2,grid:{diameters:Ds,clearances:Cs,mouths:Ms},ms:Math.round(performance.now()-t0)};}
reg({id:'kit.coupon',group:'kit',summary:'ボールジョイントの試し刷り。隙間（clearances 既定 0.05/0.10/0.15/0.20）× 口の比（mouths 既定 0.84/0.86/0.88）の格子を、ボール径 diameters（既定 [7,10]＝肩・股と首）ごとに、「受けの付いた台」と「ボールの付いた棒」の2部品として作る（台に値の刻印 D-隙間×100-口×100）。apply:false（既定）は格子の案だけ。apply:true で体を作る（history.undo で戻る）。作ったあと kit.layout / kit.export（3mf）でプレートに並べて書き出せる',
  params:{apply:'true=体を作る',diameters:'ボール径 mm の配列（既定 [7,10]）',clearances:'隙間 mm の配列',mouths:'口/ボール径 の配列',fit:'{wall,neck}（壁・首の比。既定 1.6 / 0.55）'},example:{apply:false},
  async run(p){const Ds=Array.isArray(p.diameters)&&p.diameters.length?p.diameters.map(Number):[7,10],Cs=Array.isArray(p.clearances)&&p.clearances.length?p.clearances.map(Number):[0.05,0.10,0.15,0.20],Ms=Array.isArray(p.mouths)&&p.mouths.length?p.mouths.map(Number):[0.84,0.86,0.88];
    const plan=[];for(const D of Ds)for(const m of Ms)for(const c of Cs){const F=kitBallFit(D,{fit:{clearance:c,mouth:m,wall:kitFitOf(p).wall}});plan.push({tag:D+'-'+Math.round(c*100)+'-'+Math.round(m*100),D,clearance:c,mouth:m,mouthDia:F.mouth,neck:F.neck,socket:F.socket,maxTilt_deg:F.maxTilt_deg});}
    if(p.apply!==true)return{apply:false,count:plan.length,parts:plan.length*2,plan,use:'apply:true で作る → kit.layout → kit.export {format:"3mf"}。刷って、押し込めて・抜けにくく・ポーズを保つ組を選び、その値を kit.build の fit:{clearance,mouth} に入れる'};
    if(KIT.state.parts.some(pt=>kitByIdx(pt.colorIdx)))throw new Error('部品がもうある（history.undo で戻してから）');
    const r=await kitCouponMake(p);return{apply:true,...r};}});
reg({id:'frame.profiles',group:'frame',readonly:true,summary:'溶接フレームの断面（プロファイル）の一覧と、既定の寸法・断面積・外周',params:{},example:{},
  run(){ensureUserProfilesFromOps();return{profiles:Object.entries(FRAME_PROFILES).map(([k,d])=>{const P=Object.assign({},d.defaults);const g=shapeGeom(d.shape(P));const r={id:k,label:d.label,params:d.params,defaults:d.defaults,area_mm2:round(d.area(P),2),perimeter_mm:round(d.perim(P),2),bbox_mm:d.bbox(P).map(x=>round(x,3)),centroid_mm:[round(g.cx,3),round(g.cy,3)]};if(d.user)r.user=true;return r;})};}});
reg({id:'frame.standard_sizes',group:'frame',readonly:true,summary:'規格サイズの表（JIS風の呼び）。H/I/C 形鋼・山形鋼 L・T形鋼・平鋼 FB・丸棒 RB・丸パイプ P・角パイプ □。frame.member の size に呼び名（例 \'C 100×50×5×7.5\'）をそのまま渡せる。断面積つき。角の丸みとテーパは無視した近似',
  params:{family:'H|I|C|L|T|FB|RB|P|SQ|RT（省略=全部）'},example:{family:'H'},
  run(p){let rows=frameStdTable();if(p.family!==undefined)rows=rows.filter(r=>r.family===String(p.family).toUpperCase());
    rows=rows.map(r=>{const{def,P}=frameProfile(r.profile,r.size);return Object.assign({},r,{area_mm2:round(def.area(P),2),perimeter_mm:round(def.perim(P),2)});});
    return{count:rows.length,sizes:rows,note:'呼び名: H/I/C は 高さ×幅×ウェブ厚×フランジ厚、L は 辺×辺×厚、□ は 幅×高さ×肉厚、P は φ外径×肉厚、FB は 幅×厚、RB は φ直径。表に無い寸法も、形が読めれば使える'};}});
reg({id:'frame.profile_add',group:'frame',summary:'ユーザー定義の断面を足す。閉じた輪郭の点列 pts（[[x,y],…] mm）、または閉じた図形のスケッチ sketch（いちばん大きい図形が外形、中に入る図形が穴）。holes に穴の点列も渡せる。断面積・外周・重心を返す。足した断面は frame.member の profile に名前で指定でき、部材が定義を持つので保存→読み直しでも残る（部材が1本も使っていない断面は保存されない）。origin: bbox（既定。外接箱の中心を部材の軸に合わせる）| asis（点列の座標のまま）| centroid（重心を軸に合わせる）',
  params:{id:'断面の名前（組み込みと重ならない）',label:'表示名',pts:'[[x,y],…] 外形（3点以上）',holes:'[[[x,y],…],…] 穴',sketch:'閉じた図形のスケッチid（pts の代わり）',origin:'bbox|asis|centroid'},
  example:{id:'my_rect',pts:[[0,0],[20,0],[20,10],[0,10]]},
  run(p){const id=String(need(p,'id'));if(!/^[A-Za-z0-9_\-]+$/.test(id))throw new Error('id は英数字と _ - だけ');
    if(FRAME_PROFILES[id]&&!FRAME_PROFILES[id].user)throw new Error('「'+id+'」は組み込みの断面名。別の名前で');
    if(FRAME_PROFILES[id]&&weldMembers().some(o=>o.weld.profile===id))throw new Error('「'+id+'」は部材が使っている。別の名前で足すか、先にその部材を消す');
    let shapes=[];
    const polyOf=(pts,what)=>{if(!Array.isArray(pts)||pts.length<3||!pts.every(q=>Array.isArray(q)&&q.length>=2&&Number.isFinite(+q[0])&&Number.isFinite(+q[1])))throw new Error(what+'は [[x,y],…] で3点以上（数だけ）');return{type:'poly',closed:true,pts:pts.map(q=>[+q[0],+q[1]])};};
    if(p.sketch!==undefined){const sk=skById(p.sketch);const cand=sk.shapes.filter(s=>s.type==='rect'||s.type==='circle'||(s.type==='poly'&&s.closed&&Array.isArray(s.pts)&&s.pts.length>=3));
      if(!cand.length)throw new Error('スケッチ '+sk.id+' に閉じた図形（rect / circle / 閉じた poly）が無い');
      const withA=cand.map(s=>({s,a:shapeGeom([s]).area})).sort((x,y)=>y.a-x.a);const outer=withA[0].s,ob=shapeGeom([outer]).bbox;
      shapes=[outer];for(const w of withA.slice(1)){const bb=shapeGeom([w.s]).bbox;if(bb[0]>=ob[0]-1e-6&&bb[1]>=ob[1]-1e-6&&bb[2]<=ob[2]+1e-6&&bb[3]<=ob[3]+1e-6)shapes.push(w.s);}
      shapes=shapes.map(s=>jclone(s));}
    else{shapes=[polyOf(need(p,'pts'),'pts')];for(const h of(p.holes||[]))shapes.push(polyOf(h,'holes の各穴'));}
    const g0=shapeGeom(shapes);if(!(g0.area>1e-9))throw new Error('断面積が0（点列が一直線、または穴が外形より大きい）');
    const origin=p.origin===undefined?'bbox':String(p.origin);if(!['bbox','asis','centroid'].includes(origin))throw new Error('origin は bbox|asis|centroid');
    const dx=origin==='asis'?0:origin==='centroid'?-g0.cx:-(g0.bbox[0]+g0.bbox[2])/2,dy=origin==='asis'?0:origin==='centroid'?-g0.cy:-(g0.bbox[1]+g0.bbox[3])/2;
    const placed=shapes.map(s=>shiftShape(s,dx,dy));
    registerUserProfile({id,label:p.label||id,shapes:placed});
    return{id,label:p.label||id,area_mm2:round(g0.area,4),perimeter_mm:round(g0.perimOuter,4),perimeter_total_mm:round(g0.perimTotal,4),centroid_mm:[round(g0.cx,4),round(g0.cy,4)],centroid_from_axis_mm:[round(g0.cx+dx,4),round(g0.cy+dy,4)],bbox_mm:[round(g0.bbox[2]-g0.bbox[0],4),round(g0.bbox[3]-g0.bbox[1],4)],shapes:placed.length,note:'frame.member の profile に「'+id+'」を指定して使う'};}});
reg({id:'frame.member',group:'frame',summary:'部材を1本足す。profile の断面を from→to の軸に沿って押し出す。名前 id で後から継手を指す。roll は軸まわりの回転（度）。断面は軸に垂直で、軸が上下向きでなければ断面の「上」が世界のZ。size に規格の呼び（例 \'H 100×100×6×8\' \'C 100×50×5×7.5\' \'L 50×50×6\' \'□ 50×50×3.2\' \'P φ48.6×2.3\'。一覧は frame.standard_sizes）を文字で渡してもよい（profile は省略可）',
  params:{id:'部材の名前（一意）',profile:Object.keys(FRAME_PROFILES).join('|')+'（frame.profile_add で足した断面も可。size が呼びなら省略可）',size:'断面の寸法 例 {w:40,t:3}、または規格の呼び \'H 100×100×6×8\'。省略は既定',from:'[x,y,z] 始点（断面の中心）',to:'[x,y,z] 終点',roll:'軸まわりの回転 度',trims:'内部用: frame.trim / frame.extend が記録する端の切り落とし面。直接は使わない'},
  example:{id:'A',profile:'sqtube',size:{w:40,t:3},from:[0,0,0],to:[600,0,0]},
  run(p){const id=String(need(p,'id'));if(weldMembers().some(o=>o.weld.id===id))throw new Error('同じ名前の部材がある: '+id);
    const rp=resolveFrameProfile(p);if(rp.profile===undefined)throw new Error('「profile」が要る');
    const{def,P}=frameProfile(rp.profile,rp.size);const{n,u,L}=axisBasis(need(p,'from'),need(p,'to'),num(p.roll,0));
    const sk=addSketchData('floor',0,def.shape(P));sk.frame={origin:V3(p.from).toArray(),n:n.toArray(),u:u.toArray()};registerSketchFrame(sk);sk.name='部材 '+id+' の断面';
    const weld={kind:'member',id,profile:rp.profile,size:P,from:p.from.slice(),to:p.to.slice(),roll:num(p.roll,0)};
    if(rp.std)weld.std=rp.std.name;else if(typeof p.std==='string')weld.std=p.std;
    if(def.user){const g=def.shape();weld.profileDef={id:rp.profile,label:def.label,shapes:g};}
    if(p.trims&&p.trims.length)weld.trims=JSON.parse(JSON.stringify(p.trims));
    const op={type:'extrude',sketchId:sk.id,depth:L,mode:'new',label:'部材 '+id,weld};
    if(!runOp(op))throw new Error('部材を作れない');
    if(weld.trims)for(const tr of weld.trims)applyMemberTrim(op,tr);
    return{id,profile:rp.profile,length_mm:round(L,3),area_mm2:round(def.area(P),2),volume_mm3:round(def.area(P)*L,1)};}});
// 継手: 接点を共有する2部材の端を処理する
function endOf(op,point,tol){const A=V3(op.weld.from),B=V3(op.weld.to),P=V3(point);if(A.distanceTo(P)<tol)return'from';if(B.distanceTo(P)<tol)return'to';return null;}
function cutHalfSpace(body,P,normal,keepSideNegative,label,weldInfo){
  // P を通り normal を法線とする平面で切り、(x-P)·normal<=0 (keepSideNegative) 側を残す。大きな直方体を切る道具にして body から引く。
  const n=normal.clone().normalize();const ref=Math.abs(n.z)>0.9?new THREE.Vector3(1,0,0):new THREE.Vector3(0,0,1);const u=ref.clone().addScaledVector(n,-ref.dot(n)).normalize();
  const BIG=20000;const dir=keepSideNegative?1:-1; // 切り捨てる側 = +n（keepNegative の時）
  const sk=addSketchData('floor',0,[{type:'rect',x:-BIG,y:-BIG,w:2*BIG,h:2*BIG}]);sk.frame={origin:P.toArray(),n:n.toArray(),u:u.toArray()};registerSketchFrame(sk);sk.name='切断面 '+label;
  const idx=idxOf(body);
  if(!runOp({type:'extrude',sketchId:sk.id,depth:BIG,invert:!keepSideNegative,mode:'new',label:'切断の道具 '+label,weld:weldInfo}))throw new Error('切断の道具を作れない');
  const t=bodies[bodies.length-1];if(!runOp({type:'bodyop',op:'subtract',bodyIdxs:[idx,idxOf(t)],weld:weldInfo}))throw new Error('継手の切断に失敗（'+label+'）');
}
reg({id:'frame.joint',group:'frame',summary:'2部材の端の継手。type: mitre=留め（二等分面で切る。角パイプの枠など）/ cope=突き合わせ（b の端を a の外形でくり抜く。b が a に突き当たるT字）/ butt=そのまま（何もしない・溶接表にだけ載る）。point は2部材が出会う点（a の端か a の途中）。端の角度と溶接長は frame.cutlist / frame.welds に出る',
  params:{type:'mitre|cope|butt',a:'部材名',b:'部材名',point:'[x,y,z] 出会う点（mitre は a と b の共通の端）'},example:{type:'mitre',a:'A',b:'B',point:[0,0,0]},
  run(p){const type=need(p,'type');if(!['mitre','cope','butt'].includes(type))throw new Error('type は mitre/cope/butt');
    const opA=memberByName(need(p,'a')),opB=memberByName(need(p,'b'));if(opA===opB)throw new Error('a と b は別の部材');const P=V3(need(p,'point'));
    const bodyA=bodies.find(b=>(b.sourceOps||[]).includes(opA)),bodyB=bodies.find(b=>(b.sourceOps||[]).includes(opB));if(!bodyA||!bodyB)throw new Error('部材の体が見つからない（履歴を作り直したか）');
    const A=memberAxis(opA),B=memberAxis(opB),tol=Math.max(0.5,Math.min(A.L,B.L)*1e-4);const eA=endOf(opA,p.point,tol),eB=endOf(opB,p.point,tol);
    const outA=eA==='from'?A.n.clone():eA==='to'?A.n.clone().negate():null,outB=eB==='from'?B.n.clone():eB==='to'?B.n.clone().negate():null; // 接点から部材の中へ向かう向き
    const info={kind:'joint',type,a:opA.weld.id,b:opB.weld.id,point:p.point.slice(),endA:eA,endB:eB};
    if(type==='butt'){weldOpsAdd(info);return{type,a:opA.weld.id,b:opB.weld.id,note:'形は変えない。溶接表に載る'};}
    if(type==='mitre'){if(!outA||!outB)throw new Error('mitre は、a・b の両方の端が point にある時だけ（端どうしの角）');
      const ang=Math.acos(Math.max(-1,Math.min(1,outA.dot(outB))))*180/Math.PI;if(ang<1||ang>179)throw new Error('2部材が平行に近く、留めにならない（角度 '+ang.toFixed(1)+'°）');
      const m=outA.clone().sub(outB).normalize();     // 留め面の法線（A側の中へ向かう方向 - B側の中へ向かう方向）
      // A は (x-P)·m >= 0 の側（Aの中）を残す → 切り捨てる側は -m 側。B は逆。
      // 部材は中心線の端までしか無いので、そのまま切ると外側の角が欠ける。外側の角まで届くよう、端をいったん延ばしてから留め面で切る
      const phi=(180-ang)/2*Math.PI/180;
      for(const [mop,end] of [[opA,eA],[opB,eB]]){const{def,P:PP}=frameProfile(mop.weld.profile,mop.weld.size);const[bw,bh]=def.bbox(PP);
        extendMember(mop,end,Math.hypot(bw,bh)/2*Math.tan(phi)+1,info);}
      cutHalfSpace(bodyOfOp(opA),P,m.clone().negate(),true,opA.weld.id+'-'+opB.weld.id+' 留め(A)',info);
      cutHalfSpace(bodyOfOp(opB),P,m,true,opA.weld.id+'-'+opB.weld.id+' 留め(B)',info);
      return{type,a:opA.weld.id,b:opB.weld.id,between_deg:round(ang,3),cut_angle_deg:round(ang/2,3),note:'留めの切断角は、2部材のなす角の半分（軸に対して）'};}
    // cope: b の端(または p に近い端)を、a の体でくり抜く（b を a で引く）。a は残る
    if(!eB)throw new Error('cope は b の端が point にある時（b が a に突き当たる）');
    // 道具 = a の外形（中が空の管でも、外側の輪郭を塞いだ中身つきの形）を a の軸方向に押し出したもの。b をこれで引く（b が a の外面でぴたり止まる）
    {const{def,P:PP}=frameProfile(opA.weld.profile,opA.weld.size);const{n:na,u:ua,L:La}=axisBasis(opA.weld.from,opA.weld.to,opA.weld.roll);
     const sk=addSketchData('floor',0,[def.shape(PP)[0]]);sk.frame={origin:V3(opA.weld.from).toArray(),n:na.toArray(),u:ua.toArray()};registerSketchFrame(sk);sk.name='くり抜きの道具 '+opA.weld.id;
     if(!runOp({type:'extrude',sketchId:sk.id,depth:La,mode:'new',label:'くり抜きの道具 '+opA.weld.id,weld:info}))throw new Error('くり抜きの道具を作れない');}
    const dup=bodies[bodies.length-1];if(!runOp({type:'bodyop',op:'subtract',bodyIdxs:[idxOf(bodyOfOp(opB)),idxOf(dup)],weld:info}))throw new Error('くり抜きに失敗');
    return{type,a:opA.weld.id,b:opB.weld.id,note:'b の端を a の外形でくり抜いた。a は変わらない'};}});
function bodyOfOp(op){const b=bodies.find(x=>(x.sourceOps||[]).includes(op));if(!b)throw new Error('部材「'+op.weld.id+'」の体が見つからない');return b;}
function extendMember(op,end,E,info){ // 部材の端を、同じ断面のまま E mm 延ばす（留めのために。切ったあとは外側の角にだけ残る）
  const{def,P}=frameProfile(op.weld.profile,op.weld.size);const{n,u}=axisBasis(op.weld.from,op.weld.to,op.weld.roll);
  const sk=addSketchData('floor',0,def.shape(P));sk.frame={origin:V3(end==='to'?op.weld.to:op.weld.from).toArray(),n:n.toArray(),u:u.toArray()};registerSketchFrame(sk);sk.name='部材 '+op.weld.id+' の端の延長';
  const body=bodyOfOp(op);
  if(!runOp({type:'extrude',sketchId:sk.id,depth:E,invert:end==='from',mode:'new',label:'端の延長 '+op.weld.id,weld:info}))throw new Error('端を延ばせない');
  const ext=bodies[bodies.length-1];if(!runOp({type:'bodyop',op:'union',bodyIdxs:[idxOf(body),idxOf(ext)],weld:info}))throw new Error('端の延長を部材に合体できない');
  const nb=bodyOfOp(op);if(nb&&body&&body.name&&!/^合体/.test(body.name))nb.name=body.name;}
function weldOpsAdd(info){ // 形を変えない継手(butt)の記録は、履歴を汚さないよう、部材 b の op の weld.joints に積む
  const opB=memberByName(info.b);opB.weld.joints=opB.weld.joints||[];opB.weld.joints.push(info);}
reg({id:'frame.cap',group:'frame',summary:'部材の端に端板（エンドキャップ）を付ける。断面の外形と同じ大きさ・厚み thickness の板を、端面の外側に足す（部材と合体）',
  params:{member:'部材名',end:'from|to',thickness:'板厚 mm(既定 6)'},example:{member:'A',end:'to',thickness:6},
  run(p){const op=memberByName(need(p,'member'));const end=need(p,'end');if(!['from','to'].includes(end))throw new Error('end は from/to');const t=num(p.thickness,6);if(!(t>0))throw new Error('thickness は正の数');
    const{def,P}=frameProfile(op.weld.profile,op.weld.size);const[bw,bh]=def.bbox(P);const A=memberAxis(op);const origin=(end==='to'?A.to:A.from).clone();const dirOut=end==='to'?A.n.clone():A.n.clone().negate();
    const{u}=axisBasis(op.weld.from,op.weld.to,op.weld.roll);
    const sk=addSketchData('floor',0,[{type:'rect',x:-bw/2,y:-bh/2,w:bw,h:bh}]);sk.frame={origin:origin.toArray(),n:dirOut.toArray(),u:u.toArray()};registerSketchFrame(sk);sk.name='端板 '+op.weld.id;
    const body=bodies.find(b=>(b.sourceOps||[]).includes(op));if(!body)throw new Error('部材の体が見つからない');
    if(!runOp({type:'extrude',sketchId:sk.id,depth:t,mode:'new',label:'端板 '+op.weld.id+'('+end+')',weld:{kind:'cap',member:op.weld.id,end,thickness:t,width:bw,height:bh}}))throw new Error('端板を足せない');
    {const plate=bodies[bodies.length-1];if(!runOp({type:'bodyop',op:'union',bodyIdxs:[idxOf(body),idxOf(plate)],weld:{kind:'cap-merge',member:op.weld.id}}))throw new Error('端板を部材に合体できない');} // 押し出しの union は、外接箱が触れる体すべてと融合する。隣の部材まで融合しないよう、部材とだけ明示的に合体する
    return{member:op.weld.id,end,plate:[bw,bh,t]};}});
reg({id:'frame.gusset',group:'frame',summary:'ガセット（三角の補強板）を足す。3点 points が三角形の頂点。thickness は板厚。板は3点を含む面に置き、板厚は面の両側へ半分ずつ',
  params:{points:'[[x,y,z],[x,y,z],[x,y,z]]',thickness:'板厚 mm(既定 6)'},example:{points:[[0,0,0],[80,0,0],[0,80,0]],thickness:6},
  run(p){const pts=(need(p,'points')||[]).map(V3);if(pts.length!==3)throw new Error('points は3点');const t=num(p.thickness,6);const e1=pts[1].clone().sub(pts[0]),e2=pts[2].clone().sub(pts[0]);const n=new THREE.Vector3().crossVectors(e1,e2);const area2=n.length();if(area2<1e-6)throw new Error('3点が一直線');n.normalize();
    const u=e1.clone().normalize(),w=new THREE.Vector3().crossVectors(n,u);const uv=pts.map(q=>[q.clone().sub(pts[0]).dot(u),q.clone().sub(pts[0]).dot(w)]);
    const sk=addSketchData('floor',0,[{type:'poly',closed:true,pts:uv}]);sk.frame={origin:pts[0].toArray(),n:n.toArray(),u:u.toArray()};registerSketchFrame(sk);sk.name='ガセット';
    if(!runOp({type:'extrude',sketchId:sk.id,depth:t,both:true,mode:'new',label:'ガセット',weld:{kind:'gusset',points:p.points,thickness:t,area_mm2:area2/2}}))throw new Error('ガセットを作れない');return{thickness:t,area_mm2:round(area2/2,2)};}});
// ---- 部材の編集・トリム・延長（2026-12-17 第3波）-------------------------------------------------------------------
// 部材・継手・端板・ガセット・台座・ビードは、履歴の中の weld 付きの操作として残っている。編集は「いまのフレームを部品表（spec）に読み戻す →
// 部品表を直す → フレーム部分の履歴を捨てて同じ順で作り直す」で行う。作り直しが失敗したら元の部品表で作り直して断る（途中の状態は残さない）。
// 条件: 最初の weld 操作より後ろに、フレーム以外の操作（穴など）が無いこと。履歴を巻き戻している間・抑制中の操作がある時も断る。
const FRAME_CMD={member:'frame.member',joint:'frame.joint',cap:'frame.cap',gusset:'frame.gusset',plate:'frame.plate',bead:'frame.weld_bead'};
const jclone=(x)=>JSON.parse(JSON.stringify(x));
function frameTail(){
  if(historyPos>=0&&historyPos<ops.length)throw new Error('履歴を途中まで巻き戻している。やり直し（history.redo）で最後まで進めてから');
  const first=ops.findIndex(o=>o.weld);
  if(first>=0)for(let i=first;i<ops.length;i++){const o=ops[i];
    if(!o.weld)throw new Error('部材より後ろに、フレーム以外の操作「'+(o.label||o.type)+'」がある。部材の編集は履歴を作り直すため、フレーム以外の操作を先に取り消すか、履歴の並べ替えでフレームを後ろにまとめる');
    if(o.suppressed)throw new Error('抑制している操作「'+(o.label||o.type)+'」がある。抑制を解いてから');}
  return first;}
function frameSpec(){
  ensureUserProfilesFromOps();
  const spec=[],seen=new Set(),butts=[];const jkey=(j)=>j.type+'|'+j.a+'|'+j.b+'|'+(j.point||[]).join(',');
  for(const o of activeOps()){const w=o.weld;if(!w)continue;
    if(w.kind==='member'){const p={id:w.id,profile:w.profile,size:jclone(w.size),from:w.from.slice(),to:w.to.slice(),roll:w.roll||0};if(w.trims)p.trims=jclone(w.trims);if(w.std)p.std=w.std;spec.push({k:'member',p});for(const j of(w.joints||[]))butts.push(j);}
    else if(w.kind==='joint'){const k=jkey(w);if(seen.has(k))continue;seen.add(k);spec.push({k:'joint',p:{type:w.type,a:w.a,b:w.b,point:w.point.slice()}});}
    else if(w.kind==='cap')spec.push({k:'cap',p:{member:w.member,end:w.end,thickness:w.thickness}});
    else if(w.kind==='gusset')spec.push({k:'gusset',p:{points:jclone(w.points),thickness:w.thickness}});
    else if(w.kind==='plate'&&w.spec)spec.push({k:'plate',p:jclone(w.spec)});
    else if(w.kind==='bead'&&w.spec)spec.push({k:'bead',p:jclone(w.spec)});}
  const bj=[];for(const j of butts){const k=jkey(j);if(seen.has(k))continue;seen.add(k);bj.push({k:'joint',p:{type:j.type,a:j.a,b:j.b,point:j.point.slice()}});}
  const at=spec.findIndex(e=>e.k==='plate'||e.k==='bead');spec.splice(at<0?spec.length:at,0,...bj);
  return spec;}
function frameRebuild(spec){
  const first=frameTail();
  if(first>=0){for(const o of ops.slice(first)){if(o.sketchId!==undefined){const k=sketches.findIndex(s=>s.id===o.sketchId);if(k>=0){try{disposeSketchGroup(sketches[k]);}catch(_){}delete PLANES['face:'+o.sketchId];sketches.splice(k,1);}}}
    ops.length=first;historyPos=-1;replayOps();}
  for(const k of Object.keys(bodyColors))if(+k>=bodyN)delete bodyColors[k]; // 作り直す部分の体の色（作成順の番号で持つ）を捨てる
  for(const e of spec)REG.get(FRAME_CMD[e.k]).run(jclone(e.p));
  try{refreshHistory();}catch(_){}}
function frameEdit(mutator){
  const old=frameSpec();const spec=jclone(old);const info=mutator(spec);
  try{frameRebuild(spec);}
  catch(e){try{frameRebuild(old);}catch(e2){throw new Error(e.message+'（元に戻す途中でも失敗した: '+e2.message+'）');}throw e;}
  return info;}
const specMember=(spec,id)=>{const e=spec.find(x=>x.k==='member'&&x.p.id===id);if(!e)throw new Error('部材「'+id+'」が無い。いまの部材: '+spec.filter(x=>x.k==='member').map(x=>x.p.id).join(', '));return e;};
const d3=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);
function moveJointPoints(spec,id,oldPt,newPt){let n=0;for(const e of spec){if(e.k!=='joint'||(e.p.a!==id&&e.p.b!==id))continue;if(d3(e.p.point,oldPt)<0.5){e.p.point=newPt.slice();n++;}}return n;}
reg({id:'frame.set',group:'frame',summary:'部材を直す。roll=軸まわりの回転（度。断面の向きが変わる）、profile / size=断面（size は規格の呼びでも可。一部の寸法だけ渡すと、いまの寸法に重ねる）、from / to=端の位置。継手の点が部材の端にあれば、新しい端へ付け替える（相手の部材の端が合わなくなって継手が成り立たなければ、元に戻して断る）。部材と、その後ろのフレーム全体を作り直す',
  params:{id:'部材の名前',roll:'軸まわりの回転 度',profile:'断面の種類',size:'断面の寸法 {w:..} か規格の呼び',from:'[x,y,z] 新しい始点',to:'[x,y,z] 新しい終点'},example:{id:'A',roll:90},
  run(p){const id=String(need(p,'id'));
    if(p.roll===undefined&&p.profile===undefined&&p.size===undefined&&p.from===undefined&&p.to===undefined)throw new Error('roll / profile / size / from / to のどれかが要る');
    const info=frameEdit(spec=>{const e=specMember(spec,id),m=e.p;const old={from:m.from.slice(),to:m.to.slice()};
      if(p.roll!==undefined){if(!Number.isFinite(+p.roll))throw new Error('roll は数（度）');m.roll=+p.roll;}
      if(p.profile!==undefined||p.size!==undefined){const rp=resolveFrameProfile({profile:p.profile!==undefined?p.profile:undefined,size:p.size});
        const prof=rp.profile!==undefined?rp.profile:m.profile;
        if(prof!==m.profile){m.profile=prof;m.size=rp.size&&typeof rp.size==='object'?rp.size:{};delete m.std;}
        else if(rp.size&&typeof rp.size==='object'){m.size=Object.assign({},m.size,rp.size);}
        if(rp.std)m.std=rp.std.name;else delete m.std;}
      let moved=0;
      for(const end of ['from','to']){if(p[end]!==undefined){const q=p[end];if(!Array.isArray(q)||q.length!==3||!q.every(Number.isFinite))throw new Error(end+' は [x,y,z]');m[end]=q.slice();moved+=moveJointPoints(spec,id,old[end],q);}}
      if(p.from!==undefined||p.to!==undefined){if(m.trims)throw new Error('トリム・延長した端は frame.set で動かせない（frame.trim / frame.extend を使う）');}
      return{moved_joint_points:moved};});
    const op=memberByName(id);const A=memberAxis(op);const b=bodyOfOp(op);
    return{id,profile:op.weld.profile,size:op.weld.size,from:op.weld.from,to:op.weld.to,roll:op.weld.roll||0,length_mm:round(A.L,3),body:bodies.indexOf(b),joint_points_updated:info.moved_joint_points,note:'部材と後続を作り直した'};}});
reg({id:'frame.remove',group:'frame',summary:'フレームの部品を消す。id=部材（その部材を指す継手・端板・台座・ビードも一緒に外す。ガセットがその部材の近くにあれば、理由を言って断る＝先に gusset を消す）。ほかに joint:{a,b}、cap:{member,end}、gusset:番号（frame.list の並び）、plate:名前、bead:名前。消すと体の数・溶接長が減る',
  params:{id:'部材の名前',joint:'{a,b} の継手',cap:'{member,end}',gusset:'ガセットの番号 0〜',plate:'台座の名前',bead:'ビードの名前'},example:{id:'A'},
  run(p){const kinds=['id','joint','cap','gusset','plate','bead'].filter(k=>p[k]!==undefined);if(kinds.length!==1)throw new Error('id / joint / cap / gusset / plate / bead のどれか1つを渡す');
    const removed={members:0,joints:0,caps:0,gussets:0,plates:0,beads:0};
    frameEdit(spec=>{const drop=(f,key)=>{for(let i=spec.length-1;i>=0;i--)if(f(spec[i])){spec.splice(i,1);removed[key]++;}};
      if(p.id!==undefined){const id=String(p.id);const m=specMember(spec,id).p;
        const g=frameProfile(m.profile,m.size);const[bw,bh]=g.def.bbox(g.P);const rad=Math.hypot(bw,bh)/2+1;
        const A=V3(m.from),B=V3(m.to),ab=B.clone().sub(A),L2=ab.lengthSq();const bad=[];let gi=0;
        for(const e of spec){if(e.k!=='gusset')continue;const near=e.p.points.some(q=>{const Q=V3(q);const t=Math.max(0,Math.min(1,Q.clone().sub(A).dot(ab)/L2));return A.clone().addScaledVector(ab,t).distanceTo(Q)<=rad;});if(near)bad.push(gi);gi++;}
        if(bad.length)throw new Error('部材「'+id+'」のそばにガセット（番号 '+bad.join(', ')+'）があり、部材だけを消すと板が宙に浮く。先に frame.remove {gusset:'+bad[0]+'} で外す');
        const beadHit=(e)=>e.k==='bead'&&(e.p.a===id||e.p.b===id);
        drop(beadHit,'beads');drop(e=>e.k==='joint'&&(e.p.a===id||e.p.b===id),'joints');drop(e=>e.k==='cap'&&e.p.member===id,'caps');drop(e=>e.k==='plate'&&e.p.member===id,'plates');
        const at=spec.findIndex(e=>e.k==='member'&&e.p.id===id);spec.splice(at,1);removed.members++;}
      else if(p.joint!==undefined){const a=need(p.joint,'a'),b=need(p.joint,'b');
        const has=spec.some(e=>e.k==='joint'&&((e.p.a===a&&e.p.b===b)||(e.p.a===b&&e.p.b===a)));if(!has)throw new Error('継手 '+a+'–'+b+' が無い');
        drop(e=>e.k==='bead'&&((e.p.a===a&&e.p.b===b)||(e.p.a===b&&e.p.b===a)),'beads');drop(e=>e.k==='joint'&&((e.p.a===a&&e.p.b===b)||(e.p.a===b&&e.p.b===a)),'joints');}
      else if(p.cap!==undefined){drop(e=>e.k==='cap'&&e.p.member===need(p.cap,'member')&&e.p.end===need(p.cap,'end'),'caps');if(!removed.caps)throw new Error('その端板が無い');}
      else if(p.gusset!==undefined){const idx=+p.gusset;let gi=-1,at=-1;spec.forEach((e,i)=>{if(e.k==='gusset'){gi++;if(gi===idx)at=i;}});if(at<0)throw new Error('ガセット番号 '+p.gusset+' が無い（frame.list の gussets は 0 から）');spec.splice(at,1);removed.gussets++;}
      else if(p.plate!==undefined){drop(e=>e.k==='plate'&&e.p.id===String(p.plate),'plates');if(!removed.plates)throw new Error('台座「'+p.plate+'」が無い');}
      else if(p.bead!==undefined){drop(e=>e.k==='bead'&&e.p.id===String(p.bead),'beads');if(!removed.beads)throw new Error('ビード「'+p.bead+'」が無い');}});
    return{removed,bodies:bodies.length,members:weldMembers().length};}});
reg({id:'frame.spec',group:'frame',readonly:true,summary:'いまのフレームの部品表（部材・継手・端板・ガセット・台座・ビードを作った順に並べたもの）。frame.rebuild に渡すと同じフレームを作り直せる（画面の取り消しが使う）。editable=false の時は、フレーム以外の操作が混じっていて作り直せない（reason に理由）',
  params:{},example:{},run(){let editable=true,reason=null;try{frameTail();}catch(e){editable=false;reason=e.message;}return{editable,reason,count:weldMembers().length,spec:frameSpec()};}});
reg({id:'frame.rebuild',group:'frame',summary:'部品表 spec（frame.spec の spec）から、フレームの履歴を作り直す。失敗したら元のフレームに戻して断る',
  params:{spec:'frame.spec の spec'},example:{spec:[]},run(p){const spec=need(p,'spec');if(!Array.isArray(spec))throw new Error('spec は配列');const old=frameSpec();
    try{frameRebuild(spec);}catch(e){try{frameRebuild(old);}catch(e2){throw new Error(e.message+'（元に戻す途中でも失敗した: '+e2.message+'）');}throw e;}
    return{members:weldMembers().length,bodies:bodies.length};}});
// ---- トリム・延長 ---------------------------------------------------------------------------------------------
function memberUV(op){const{n,u}=axisBasis(op.weld.from,op.weld.to,op.weld.roll);const v=new THREE.Vector3().crossVectors(n,u).normalize();return{n,u,v};}
const isRoundProfile=(name)=>name==='rodtube'||name==='round';
// 点 X0 から方向 d へ進む線が、部材 opT の外形に入る所。{t, point, f（入る面の外向き法線）}。丸い断面は円柱の接面
function hitMember(X0,d,opT){
  const{n,u,v}=memberUV(opT);const{def,P}=frameProfile(opT.weld.profile,opT.weld.size);const[bw,bh]=def.bbox(P);const C=V3(opT.weld.from);const rel=X0.clone().sub(C);
  if(isRoundProfile(opT.weld.profile)){const R=bw/2;const dp=d.clone().addScaledVector(n,-d.dot(n)),rp=rel.clone().addScaledVector(n,-rel.dot(n));const a=dp.lengthSq(),b=2*rp.dot(dp),c=rp.lengthSq()-R*R;
    if(a<1e-9)throw new Error('部材「'+opT.weld.id+'」と平行で、当たらない');const disc=b*b-4*a*c;if(disc<0)throw new Error('部材「'+opT.weld.id+'」に当たらない（軸が外れている）');
    const t=(-b-Math.sqrt(disc))/(2*a);const pt=X0.clone().addScaledVector(d,t);const r=pt.clone().sub(C);const f=r.addScaledVector(n,-r.dot(n)).normalize();return{t,point:pt,f};}
  let tIn=-Infinity,tOut=Infinity,fIn=null;
  for(const[ax,h]of[[u,bw/2],[v,bh/2]]){const dd=d.dot(ax),rr=rel.dot(ax);
    if(Math.abs(dd)<1e-9){if(Math.abs(rr)>h)throw new Error('部材「'+opT.weld.id+'」に当たらない（軸が外れている）');continue;}
    const t1=(-h-rr)/dd,t2=(h-rr)/dd;const lo=Math.min(t1,t2),hi=Math.max(t1,t2);if(lo>tIn){tIn=lo;fIn=dd>0?ax.clone().negate():ax.clone();}tOut=Math.min(tOut,hi);}
  if(tIn>tOut)throw new Error('部材「'+opT.weld.id+'」に当たらない（軸が外れている）');
  return{t:tIn,point:X0.clone().addScaledVector(d,tIn),f:fIn};}
function frameTrimPlanes(op,end,target){
  // 戻り: [{P:Vector3, n:Vector3(切り捨てる側へ向く外向き), t, label}]
  const X0=V3(op.weld[end]),d=memberAxis(op).n.clone();if(end==='from')d.negate();const out=[];
  const list=Array.isArray(target)?target:[target];if(!list.length)throw new Error('target が空');
  for(const T of list){
    if(T.member!==undefined){const ot=memberByName(T.member);if(ot===op)throw new Error('自分自身は目標にできない');const h=hitMember(X0,d,ot);out.push({P:h.point,n:h.f.clone().negate(),t:h.t,label:'部材 '+T.member});}
    else if(T.plane!==undefined){const P=V3(need(T.plane,'point')),nn=V3(need(T.plane,'normal')).normalize();if(!(nn.length()>0.5))throw new Error('plane.normal が0');
      const dn=d.dot(nn);if(Math.abs(dn)<0.05)throw new Error('平面が部材の軸とほぼ平行で、端が届かない');const t=P.clone().sub(X0).dot(nn)/dn;const n=dn>0?nn:nn.clone().negate();out.push({P,n,t,label:'平面'});}
    else if(T.point!==undefined){const P=V3(T.point);const t=P.clone().sub(X0).dot(d);out.push({P:X0.clone().addScaledVector(d,t),n:d.clone(),t,label:'点'});}
    else throw new Error('target は {member} / {plane:{point,normal}} / {point} のどれか（配列でマルチトリム）');}
  return out;}
function applyMemberTrim(op,tr){
  const end=tr.end;const{def,P}=frameProfile(op.weld.profile,op.weld.size);const[bw,bh]=def.bbox(P);const d=memberAxis(op).n.clone();if(end==='from')d.negate();
  let E=0;for(const pl of tr.planes){const c=Math.min(0.999,Math.abs(d.dot(V3(pl.n))));E=Math.max(E,Math.hypot(bw,bh)/2*Math.sqrt(1-c*c)/c+1);}
  const info={kind:'trim',member:op.weld.id,end};
  extendMember(op,end,E,info);
  for(const pl of tr.planes)cutHalfSpace(bodyOfOp(op),V3(pl.p),V3(pl.n),true,op.weld.id+' '+(end==='to'?'終点':'始点')+' '+pl.label,info);}
function frameTrimExtend(p,mode){
  const id=String(need(p,'member')),end=need(p,'end');if(!['from','to'].includes(end))throw new Error('end は from/to');const target=need(p,'target');
  const op=memberByName(id);const pls=frameTrimPlanes(op,end,target);const X0=V3(op.weld[end]);const d=memberAxis(op).n.clone();if(end==='from')d.negate();
  const tEnd=Math.max(...pls.map(x=>x.t));
  if(mode==='trim'&&tEnd>-1e-6)throw new Error('端は目標にすでに届いている（または手前）。伸ばすなら frame.extend を使う（あと '+round(tEnd,3)+' mm）');
  if(mode==='extend'&&tEnd<1e-6)throw new Error('端は目標をすでに越えている。切り詰めるなら frame.trim を使う（'+round(-tEnd,3)+' mm 越え）');
  const newEnd=X0.clone().addScaledVector(d,tEnd);const other=V3(op.weld[end==='to'?'from':'to']);if(newEnd.clone().sub(other).dot(d)<=1e-6)throw new Error('切り詰めると部材の長さが0以下になる');
  const oldLen=memberAxis(op).L;
  frameEdit(spec=>{const m=specMember(spec,id).p;const old=m[end].slice();m[end]=newEnd.toArray().map(x=>+x.toFixed(6));moveJointPoints(spec,id,old,m[end]);
    m.trims=(m.trims||[]).filter(t=>t.end!==end);m.trims.push({end,mode,planes:pls.map(x=>({p:x.P.toArray().map(v=>+v.toFixed(6)),n:x.n.toArray().map(v=>+v.toFixed(6)),label:x.label})),targets:pls.map(x=>x.label)});});
  const nop=memberByName(id);const A=memberAxis(nop);
  return{id,end,mode,old_length_mm:round(oldLen,3),length_mm:round(A.L,3),end_point:nop.weld[end],targets:pls.map(x=>x.label),planes:pls.length,note:pls.length>1?'マルチトリム: 端を '+pls.length+' つの面で同時に切って角を作った':'端を目標の面で切った（斜めの面なら斜めに切る）'};}
const TARGET_DOC='{member:"B"}=部材の面（四角い断面は当たる面、丸い断面は接する面）/ {plane:{point,normal}}=平面 / {point:[x,y,z]}=点（軸に垂直に切る）/ 配列=マルチトリム（1つの端を複数の面で同時に切る）';
reg({id:'frame.trim',group:'frame',summary:'部材の端を、別の部材・平面・点まで切り詰める。端が目標の面にぴたり合う位置へ from/to を動かし、端の面を目標の面で切る（面が軸に斜めなら斜めに切る）。target が配列なら、1つの端を複数の面で同時に切って角を作る（マルチトリム）。すでに届いている・手前の時は frame.extend を促して断る',
  params:{member:'部材名',end:'from|to（どちらの端か）',target:TARGET_DOC},example:{member:'A',end:'to',target:{plane:{point:[500,0,0],normal:[1,0,0]}}},run(p){return frameTrimExtend(p,'trim');}});
reg({id:'frame.extend',group:'frame',summary:'部材の端を、別の部材・平面・点まで延ばす。端が目標の面にぴたり届く位置へ from/to を動かし、目標の面で切る（面が斜めなら斜めに切る）。target が配列なら、複数の面で同時に切って角を作る。目標をすでに越えている時は frame.trim を促して断る',
  params:{member:'部材名',end:'from|to',target:TARGET_DOC},example:{member:'A',end:'to',target:{member:'B'}},run(p){return frameTrimExtend(p,'extend');}});
const STEEL_DENSITY=7.85;
reg({id:'frame.cutlist',group:'frame',readonly:true,summary:'切断表。部材ごとに 断面・長さ(中心線)・両端の処理(留め=角度/突き合わせ)・体積・質量(g)。material か density(g/cm3)。板(端板・ガセット)も別行で載る。合計質量つき',
  params:{material:'steel(既定)|aluminum|a5052|…',density:'g/cm3'},example:{material:'steel'},
  run(p){const d=Number.isFinite(+p.density)?+p.density:(p.material?DENSITY[String(p.material).toLowerCase()]:STEEL_DENSITY);if(!d)throw new Error('material か density(g/cm3) が要る');
    const rows=[];let total=0;
    for(const op of weldMembers()){const body=bodies.find(b=>(b.sourceOps||[]).includes(op));const A=memberAxis(op);let vol=null,mass=null;
      if(body&&body.occtShape){const m=massProps(body);vol=m.volume;mass=vol/1000*d;total+=mass;}
      const joints=ops.filter(o=>o.weld&&o.weld.kind==='joint'&&(o.weld.a===op.weld.id||o.weld.b===op.weld.id));
      const ends={from:'そのまま',to:'そのまま'};const seen=new Set();
      for(const j of joints){const key=j.weld.type+j.weld.a+j.weld.b;if(seen.has(key))continue;seen.add(key);const end=j.weld.a===op.weld.id?j.weld.endA:j.weld.endB;if(!end)continue;
        if(j.weld.type==='mitre'){const other=weldMembers().find(o=>o.weld.id===(j.weld.a===op.weld.id?j.weld.b:j.weld.a));const oa=memberAxis(op),ob=memberAxis(other);const eO=j.weld.a===op.weld.id?j.weld.endB:j.weld.endA;const outA=end==='from'?oa.n.clone():oa.n.clone().negate(),outB=eO==='from'?ob.n.clone():ob.n.clone().negate();const ang=Math.acos(Math.max(-1,Math.min(1,outA.dot(outB))))*180/Math.PI;ends[end]='留め '+round(ang/2,2)+'°（相手 '+other.weld.id+'）';}
        else if(j.weld.type==='cope')ends[end]='くり抜き（相手 '+(j.weld.a===op.weld.id?j.weld.b:j.weld.a)+'）';}
      for(const j of (op.weld.joints||[])){const end=j.endB;if(end)ends[end]='突き合わせ（相手 '+j.a+'）';}
      for(const tr of (op.weld.trims||[]))ends[tr.end]=(tr.mode==='extend'?'延長':'トリム')+'（'+tr.targets.join('・')+(tr.planes.length>1?'・'+tr.planes.length+'面で切断':'')+'）';
      const{def,P}=frameProfile(op.weld.profile,op.weld.size);
      rows.push({id:op.weld.id,profile:op.weld.profile,size:op.weld.size,length_mm:round(A.L,3),from:ends.from,to:ends.to,area_mm2:round(def.area(P),2),volume_mm3:vol!==null?round(vol,1):null,mass_g:mass!==null?round(mass,1):null});}
    const plates=[];for(const op of activeOps().filter(o=>o.weld&&(o.weld.kind==='cap'||o.weld.kind==='gusset'))){
      if(op.weld.kind==='cap'){const vol=op.weld.width*op.weld.height*op.weld.thickness;plates.push({kind:'端板',member:op.weld.member,end:op.weld.end,size:[op.weld.width,op.weld.height,op.weld.thickness],mass_g:round(vol/1000*d,1)});total+=vol/1000*d;}
      else{const vol=op.weld.area_mm2*op.weld.thickness;plates.push({kind:'ガセット',area_mm2:round(op.weld.area_mm2,1),thickness:op.weld.thickness,mass_g:round(vol/1000*d,1)});total+=vol/1000*d;}}
    for(const op of activeOps().filter(o=>o.weld&&o.weld.kind==='plate')){const w=op.weld,vol=w.volume_mm3,m=vol/1000*d;
      plates.push({kind:'台座',id:w.spec.id,member:w.member,end:w.end,size:w.size,holes:w.holes_n,hole_dia:w.hole_dia,area_mm2:round(w.area_mm2,1),thickness:w.size[2],volume_mm3:round(vol,1),mass_g:round(m,1),merged:w.merged});if(!w.merged)total+=m;}
    return{density_g_cm3:d,members:rows,plates,member_count:rows.length,total_mass_g:round(total,1),total_mass_kg:round(total/1000,3),total_length_mm:round(rows.reduce((a,r)=>a+r.length_mm,0),2),note:'長さは断面の中心線の長さ。留めの端は、中心線が接点で出会う前提'};}});
reg({id:'frame.welds',group:'frame',readonly:true,summary:'溶接表。継手ごとに 種類・相手・溶接長（留めと突き合わせは断面の外周）。合計の溶接長（mm）と、継手の数。frame.weld_bead でビードを足した継手には、脚長・溶接記号が付き、beads に ビードごとの 溶接長・体積・質量（density g/cm3 既定 7.85）が載る（ビードがある時だけ）',
  params:{density:'溶接金属の密度 g/cm3（既定 7.85）'},example:{},
  run(p){p=p||{};const dens=Number.isFinite(+p.density)&&p.density!==undefined?+p.density:STEEL_DENSITY;const rows=[];const joints=activeOps().filter(o=>o.weld&&o.weld.kind==='joint');const seen=new Set();
    const add=(j)=>{const key=j.type+'|'+j.a+'|'+j.b+'|'+(j.point||[]).join(',');if(seen.has(key))return;seen.add(key);
      const mb=weldMembers().find(o=>o.weld.id===j.b);const{def,P}=frameProfile(mb.weld.profile,mb.weld.size);const len=def.perim(P);
      rows.push({type:j.type,a:j.a,b:j.b,point:j.point,weld_length_mm:round(len,2),note:j.type==='mitre'?'全周溶接（断面の外周）':j.type==='cope'?'b の外周に沿って全周':'突き合わせの外周'});};
    for(const j of joints)add(j.weld);for(const m of weldMembers())for(const j of (m.weld.joints||[]))add(j);
    for(const op of activeOps().filter(o=>o.weld&&o.weld.kind==='cap')){const mb=memberByName(op.weld.member);const{def,P}=frameProfile(mb.weld.profile,mb.weld.size);rows.push({type:'cap',a:op.weld.member,b:'端板('+op.weld.end+')',weld_length_mm:round(2*(op.weld.width+op.weld.height),2),note:'端板の外周'});}
    const out={count:rows.length,joints:rows,total_weld_length_mm:round(rows.reduce((a,r)=>a+r.weld_length_mm,0),2)};
    const bops=activeOps().filter(o=>o.weld&&o.weld.kind==='bead'&&o.weld.res);
    if(bops.length){const beads=bops.map(o=>{const r=o.weld.res,sp=o.weld.spec;const vol=r.volume_mm3;return{id:sp.id,a:sp.a,b:sp.b,joint_type:r.joint_type,kind:r.kind,leg_mm:r.leg,weld_length_mm:r.length_mm,runs:r.runs,section_area_mm2:r.section_area_mm2,volume_mm3:vol,mass_g:round(vol/1000*dens,4),symbol:r.symbol};});
      for(const r of rows){const bd=beads.find(x=>(x.a===r.a&&x.b===r.b)||(x.a===r.b&&x.b===r.a));if(bd){r.leg_mm=bd.leg_mm;r.symbol=bd.symbol;r.bead=bd.id;}}
      out.beads=beads;out.total_weld_metal_volume_mm3=round(beads.reduce((a,x)=>a+x.volume_mm3,0),3);out.total_weld_metal_mass_g=round(out.total_weld_metal_volume_mm3/1000*dens,4);out.density_g_cm3=dens;}
    return out;}});
// ---- 溶接ビード・マウンティングプレート・コープ型紙（2026-12-17 第3波）----------------------------------------------------
// 溶接線 = 溶接する部材 W（継手の b、b の端が点に無ければ a）の端の外形を、相手の面（または留めの面）まで部材の壁に沿って伸ばした閉じた折れ線。
// すみ肉 = 溶接線に沿った三角断面（脚長 × 脚長）の押し出し。2つの脚は「相手の面に沿って部材の外へ」と「部材の壁に沿って部材の中へ」。
// 開先 = 継ぎ目をまたぐ二等辺三角形（底辺 2×leg×tan(開先角/2)、高さ leg）の盛り。断面積 leg²×tan(開先角/2)＝開先を埋める量と同じ。
// 点 = 継ぎ目の上に置く円柱（直径 dia・高さ height）。ビードは線分ごとの角柱（別の体）で、体の色を変える。角で互いに接するが合体はしない。
const BEAD_COLOR='#ff9d2e';
function beadOutline(def,P){ // 外形の点列（断面座標 x,y）と、外向き法線。丸は24分割
  const sh=def.shape(P)[0];let pts;
  if(sh.type==='rect')pts=[[sh.x,sh.y],[sh.x+sh.w,sh.y],[sh.x+sh.w,sh.y+sh.h],[sh.x,sh.y+sh.h]];
  else if(sh.type==='circle'){const N=24;pts=[];for(let i=0;i<N;i++){const a=2*Math.PI*i/N;pts.push([sh.cx+sh.r*Math.cos(a),sh.cy+sh.r*Math.sin(a)]);}}
  else pts=sh.pts.map(q=>q.slice());
  let a2=0;for(let i=0;i<pts.length;i++){const q=pts[i],r=pts[(i+1)%pts.length];a2+=q[0]*r[1]-r[0]*q[1];}
  if(a2<0)pts.reverse(); // 反時計回りに揃える → 辺の外向き法線は (dy,-dx)
  return pts;}
function jointSpecs(){return frameSpec().filter(e=>e.k==='joint').map(e=>e.p);}
function findJoint(a,b){const js=jointSpecs();const j=js.find(x=>(x.a===a&&x.b===b)||(x.a===b&&x.b===a));if(!j)throw new Error('継手 '+a+'–'+b+' が無い。先に frame.joint で継手を足す。いまの継手: '+js.map(x=>x.a+'–'+x.b+'('+x.type+')').join(', '));return j;}
// 溶接線: 戻り {segs:[{p0,p1,nu(外向き),f(相手の面の法線 or null),len}], total, opW, dOut, type}
function beadSeam(j){
  const opA=memberByName(j.a),opB=memberByName(j.b);const A=memberAxis(opA),B=memberAxis(opB);const tol=Math.max(0.5,Math.min(A.L,B.L)*1e-4);
  const eA=endOf(opA,j.point,tol),eB=endOf(opB,j.point,tol);let opW,eW,opT;
  if(eB){opW=opB;eW=eB;opT=opA;}else if(eA){opW=opA;eW=eA;opT=opB;}else throw new Error('継手の点に、どちらの部材の端も無い（ビードは端の継ぎ目に付ける）');
  const Aw=memberAxis(opW);const dOut=eW==='to'?Aw.n.clone():Aw.n.clone().negate();const E=V3(opW.weld[eW]);const{u,v}=memberUV(opW);
  const{def,P}=frameProfile(opW.weld.profile,opW.weld.size);const ol=beadOutline(def,P);
  const Pt=V3(j.point);let plane=null,collinear=false;
  if(j.type==='mitre'){const eAa=endOf(opA,j.point,tol),eBb=endOf(opB,j.point,tol);if(!eAa||!eBb)throw new Error('留めの継手の点が両方の端にない');
    const oa=eAa==='from'?A.n.clone():A.n.clone().negate(),ob=eBb==='from'?B.n.clone():B.n.clone().negate();plane=oa.sub(ob).normalize();}
  else{const To=memberAxis(opT);if(Math.abs(dOut.dot(To.n))>0.999){collinear=true;plane=dOut.clone();}}
  const hits=ol.map(([x,y])=>{const C=E.clone().addScaledVector(u,x).addScaledVector(v,y);
    if(plane){const dn=dOut.dot(plane);if(Math.abs(dn)<1e-6)throw new Error('溶接線が継ぎ目の面と平行');const t=Pt.clone().sub(C).dot(plane)/dn;return{point:C.addScaledVector(dOut,t),f:collinear?null:null};}
    const h=hitMember(C,dOut,opT);return{point:h.point,f:h.f};});
  const segs=[];let total=0;
  for(let i=0;i<ol.length;i++){const k=(i+1)%ol.length;const dx=ol[k][0]-ol[i][0],dy=ol[k][1]-ol[i][1];const L2=Math.hypot(dx,dy);
    const nu=u.clone().multiplyScalar(dy/L2).addScaledVector(v,-dx/L2).normalize();
    const p0=hits[i].point,p1=hits[k].point;const len=p0.distanceTo(p1);if(len<1e-6)continue;
    let f=hits[i].f&&hits[k].f?hits[i].f.clone().add(hits[k].f).normalize():null;
    segs.push({p0,p1,nu,f,len,s0:total});total+=len;}
  return{segs,total,opW,dOut,type:j.type,plane,ends:{W:eW}};}
function beadRuns(total,inter){ // 断続: [開始位置, 終了位置] の並び
  if(!inter)return[[0,total]];const L=+inter.len,Pt=+inter.pitch;if(!(L>0)||!(Pt>=L))throw new Error('intermittent は {len:溶接の長さ, pitch:ピッチ(len 以上)}');
  const runs=[];for(let s=0;s<total-1e-9;s+=Pt)runs.push([s,Math.min(s+L,total)]);return runs;}
function beadSymbol(kind,leg,inter,dia,pitch){
  if(kind==='fillet')return'▷'+leg+(inter?'-'+inter.len+'('+inter.pitch+')':'');
  if(kind==='groove')return'▽'+leg+(inter?'-'+inter.len+'('+inter.pitch+')':'');
  return'○φ'+dia+'('+pitch+')';}
function beadSection(kind,leg,angle){return kind==='fillet'?leg*leg/2:kind==='groove'?leg*leg*Math.tan(angle*Math.PI/360):0;}
reg({id:'frame.weld_bead',group:'frame',summary:'継手に溶接ビードの形を足す。kind: fillet=すみ肉（脚長 leg の直角三角形の断面を溶接線に沿って押し出す。T字・突き合わせ向き。断面積 leg²/2）/ groove=開先溶接の盛り（留めなど。断面積 leg²×tan(開先角/2)）/ spot=点溶接（直径 dia・高さ height の円柱を pitch 間隔で）。長さは継手の溶接線（部材の外周）。intermittent:{len,pitch} で断続（len の溶接を pitch ごとに）。ビードは部材とは別の体（橙色）。溶接表（frame.welds）に 脚長・溶接金属の体積と質量（鋼 7.85 g/cm3）・溶接記号（▷6 連続 / ▷6-50(100) 断続）が載る',
  params:{id:'ビードの名前（省略は W1, W2…）',a:'継手の部材名',b:'継手の部材名',kind:'fillet(既定)|groove|spot',leg:'脚長 mm（既定6。groove は深さ）',intermittent:'{len,pitch} 断続溶接',angle:'開先角 度（groove。既定60）',dia:'点溶接の直径（既定6）',height:'点溶接の高さ（既定 leg/2）',pitch:'点溶接の間隔（既定50）'},
  example:{a:'P',b:'Q',kind:'fillet',leg:6},
  run(p){const j=findJoint(String(need(p,'a')),String(need(p,'b')));const kind=p.kind===undefined?'fillet':String(p.kind);if(!['fillet','groove','spot'].includes(kind))throw new Error('kind は fillet / groove / spot');
    if(kind==='fillet'&&j.type==='mitre')throw new Error('留めの継手にすみ肉は付かない（面が斜めに合うだけ）。kind:"groove"（開先の盛り）か "spot" を使う');
    const leg=p.leg===undefined?6:+p.leg;if(!(leg>0))throw new Error('leg は正の数 mm');const angle=p.angle===undefined?60:+p.angle;if(!(angle>0&&angle<180))throw new Error('angle は 0〜180 度');
    const dia=p.dia===undefined?6:+p.dia,height=p.height===undefined?leg/2:+p.height,pitch=p.pitch===undefined?50:+p.pitch;
    const inter=p.intermittent?{len:+p.intermittent.len,pitch:+p.intermittent.pitch}:null;
    const used=new Set(activeOps().filter(o=>o.weld&&o.weld.kind==='bead').map(o=>o.weld.spec.id));let id=p.id!==undefined?String(p.id):null;
    if(id&&used.has(id))throw new Error('同じ名前のビードがある: '+id);if(!id){let k=1;while(used.has('W'+k))k++;id='W'+k;}
    const seam=beadSeam(j);const spec={id,a:j.a,b:j.b,kind,leg,angle,intermittent:inter,dia,height,pitch};
    const mk=[]; // 作る角柱 {origin,n,u, pts[[x,y]...] or circle r, depth}
    const frameOf=(origin,n,uHint)=>{const nn=n.clone().normalize();let uu=uHint.clone().addScaledVector(nn,-uHint.dot(nn));if(uu.lengthSq()<1e-9){uu=Math.abs(nn.z)>0.9?new THREE.Vector3(1,0,0):new THREE.Vector3(0,0,1);uu.addScaledVector(nn,-uu.dot(nn));}uu.normalize();const vv=new THREE.Vector3().crossVectors(nn,uu).normalize();return{origin,n:nn,u:uu,v:vv};};
    let weldLen=0,runs=0;
    if(kind==='spot'){const cnt=Math.max(1,Math.floor(seam.total/pitch+1e-9));runs=cnt;weldLen=cnt;
      for(let k=0;k<cnt;k++){const s=(k+0.5)*pitch;const sg=seam.segs.find(x=>s>=x.s0-1e-9&&s<=x.s0+x.len+1e-9)||seam.segs[seam.segs.length-1];const e=sg.p1.clone().sub(sg.p0).normalize();const c=sg.p0.clone().addScaledVector(e,s-sg.s0);
        const fr=frameOf(c,sg.nu,e);mk.push({fr,shape:[{type:'circle',cx:0,cy:0,r:dia/2}],depth:height});}}
    else{const rr=beadRuns(seam.total,inter);runs=rr.length;
      for(const[r0,r1]of rr){for(const sg of seam.segs){const a0=Math.max(r0,sg.s0),a1=Math.min(r1,sg.s0+sg.len);if(a1-a0<1e-6)continue;const e=sg.p1.clone().sub(sg.p0).normalize();
        const q0=sg.p0.clone().addScaledVector(e,a0-sg.s0),len=a1-a0;const fr=frameOf(q0,e,sg.nu);
        let tri;const nu=sg.nu;
        const perp=(x)=>{const y=x.clone().addScaledVector(e,-x.dot(e));return y.lengthSq()<1e-9?x.clone():y.normalize();}; // 溶接線に垂直な断面の中で測る（斜めの継ぎ目でも断面積が脚長²/2 になる）
        if(kind==='fillet'){let t1=nu.clone();if(sg.f){t1.addScaledVector(sg.f,-nu.dot(sg.f));if(t1.lengthSq()<1e-9)t1=nu.clone();t1.normalize();}t1=perp(t1);const t2=perp(seam.dOut.clone().negate());
          const sinA=Math.max(0.2,Math.sqrt(1-Math.pow(t1.dot(t2),2)));tri=[new THREE.Vector3(),t1.clone().multiplyScalar(leg),t2.clone().multiplyScalar(leg)];}
        else{const w=leg*Math.tan(angle*Math.PI/360);const base=perp(seam.dOut.clone());tri=[base.clone().multiplyScalar(-w),base.clone().multiplyScalar(w),perp(nu).multiplyScalar(leg)];}
        mk.push({fr,shape:[{type:'poly',closed:true,pts:tri.map(q=>[q.dot(fr.u),q.dot(fr.v)])}],depth:len});weldLen+=len;}}}
    if(!mk.length)throw new Error('ビードの長さが0');
    const area=kind==='spot'?Math.PI*(dia/2)**2:beadSection(kind,leg,angle);const vol=kind==='spot'?area*height*mk.length:area*weldLen;
    const sym=beadSymbol(kind,leg,inter,dia,pitch);const created=[];let brep=0;
    mk.forEach((m,i)=>{const sk=addSketchData('floor',0,m.shape);sk.frame={origin:m.fr.origin.toArray(),n:m.fr.n.toArray(),u:m.fr.u.toArray()};registerSketchFrame(sk);sk.name='ビード '+id+'-'+(i+1);
      const weld=i===0?{kind:'bead',spec:jclone(spec),res:{kind,leg,length_mm:round(weldLen,3),runs,pieces:mk.length,section_area_mm2:round(area,4),volume_mm3:round(vol,3),mass_g:round(vol/1000*STEEL_DENSITY,4),symbol:sym,joint_type:j.type}}:{kind:'bead-part',id};
      if(!runOp({type:'extrude',sketchId:sk.id,depth:m.depth,mode:'new',label:'ビード '+id+'-'+(i+1),weld}))throw new Error('ビードの角柱を作れない（'+(i+1)+'本目）');
      const b=bodies[bodies.length-1];b.name='ビード '+id+'-'+(i+1);bodyColors[b.colorIdx]=BEAD_COLOR;try{b.mesh.material.color.set(BEAD_COLOR);}catch(_){}created.push(bodies.indexOf(b));
      try{brep+=massProps(b).volume;}catch(_){}});
    return{id,joint:j.a+'–'+j.b,joint_type:j.type,kind,leg_mm:leg,weld_length_mm:round(weldLen,3),runs,pieces:mk.length,section_area_mm2:round(area,4),volume_mm3:round(vol,3),mass_g:round(vol/1000*STEEL_DENSITY,4),symbol:sym,brep_volume_mm3:round(brep,3),bodies:created,note:'volume_mm3 = 断面積 × 溶接長（呼び）。brep_volume_mm3 は作った体の体積（丸い外形は折れ線の近似、角は接するだけ）'};}});
// ---- マウンティングプレート（台座の板）-----------------------------------------------------------------------------
function plateHoles(h,W,H){ // 穴の指定 → [{x,y,dia}]（板の中心からの位置）
  if(h===undefined||h===null)return[];
  if(Array.isArray(h))return h.map(q=>({x:+q.x,y:+q.y,dia:+q.dia}));
  const out=[];const dia=+need(h,'dia');
  if(h.count!==undefined){const n=Math.floor(+h.count),pcd=+need(h,'pcd'),st=(+h.start||0)*Math.PI/180;if(!(n>=1))throw new Error('holes.count は1以上');for(let i=0;i<n;i++){const a=st+2*Math.PI*i/n;out.push({x:pcd/2*Math.cos(a),y:pcd/2*Math.sin(a),dia});}return out;}
  const nx=Math.floor(h.nx===undefined?2:+h.nx),ny=Math.floor(h.ny===undefined?2:+h.ny);const px=Array.isArray(h.pitch)?+h.pitch[0]:+(h.px!==undefined?h.px:h.pitch),py=Array.isArray(h.pitch)?+h.pitch[1]:+(h.py!==undefined?h.py:h.pitch);
  if(!(nx>=1&&ny>=1)||!(nx<2||px>0)||!(ny<2||py>0))throw new Error('holes は {nx,ny,pitch|px,py,dia}（ピッチは正の数）');
  for(let i=0;i<nx;i++)for(let k=0;k<ny;k++)out.push({x:(i-(nx-1)/2)*(px||0),y:(k-(ny-1)/2)*(py||0),dia});return out;}
reg({id:'frame.plate',group:'frame',summary:'マウンティングプレート（柱の足元や部材の端に付ける台座の板）を足す。部材の端 member+end の外側に付ける（端板 frame.cap と同じ向き）か、床など任意の場所 at+normal に置く。寸法 width×height（丸板は dia）・板厚 thickness・位置のずれ offset・板の面内の回転 rotate。ボルト穴: holes={nx,ny,pitch,dia}（格子）か {count,pcd,dia}（円周）か [{x,y,dia}]。merge:true なら部材と合体、false なら別の体（member があるときの既定は true）。切断表（frame.cutlist）の板の行に載る',
  params:{id:'台座の名前（省略は PL1…）',member:'部材名（端に付けるとき）',end:'from|to',at:'[x,y,z] 板の裏面の中心（member を使わないとき）',normal:'[x,y,z] 板が立ち上がる向き（at のとき。既定 [0,1,0]）',up:'板の横(u)方向の目安 [x,y,z]',width:'幅 mm（既定100）',height:'高さ mm（既定=幅）',dia:'丸板の直径（width の代わり）',thickness:'板厚 mm（既定10）',offset:'[du,dv] 板の中心を軸からずらす',rotate:'面内の回転 度',holes:'{nx,ny,pitch,dia}|{count,pcd,dia,start}|[{x,y,dia}]',merge:'部材と合体するか'},
  example:{member:'A',end:'from',width:120,height:120,thickness:10,holes:{nx:2,ny:2,pitch:80,dia:12}},
  run(p){const used=new Set(activeOps().filter(o=>o.weld&&o.weld.kind==='plate').map(o=>o.weld.spec.id));let id=p.id!==undefined?String(p.id):null;
    if(id&&used.has(id))throw new Error('同じ名前の台座がある: '+id);if(!id){let k=1;while(used.has('PL'+k))k++;id='PL'+k;}
    const t=p.thickness===undefined?10:+p.thickness;if(!(t>0))throw new Error('thickness は正の数');
    const round=p.dia!==undefined;const w=round?+p.dia:(p.width===undefined?100:+p.width),h=round?+p.dia:(p.height===undefined?w:+p.height);if(!(w>0&&h>0))throw new Error('width / height（dia）は正の数');
    const off=p.offset===undefined?[0,0]:p.offset.map(Number);const holes=plateHoles(p.holes,w,h);
    for(const q of holes){if(!(q.dia>0)||!Number.isFinite(q.x)||!Number.isFinite(q.y))throw new Error('穴は {x,y,dia} の数');
      const inside=round?Math.hypot(q.x,q.y)+q.dia/2<=w/2-0.5:(Math.abs(q.x)+q.dia/2<=w/2-0.5&&Math.abs(q.y)+q.dia/2<=h/2-0.5);if(!inside)throw new Error('穴（'+q.x.toFixed(1)+','+q.y.toFixed(1)+' φ'+q.dia+'）が板からはみ出る（縁まで 0.5 mm 以上あける）');}
    let origin,nrm,uu,op=null,end=null;
    if(p.member!==undefined){op=memberByName(String(p.member));end=need(p,'end');if(!['from','to'].includes(end))throw new Error('end は from/to');const A=memberAxis(op);origin=(end==='to'?A.to:A.from).clone();nrm=end==='to'?A.n.clone():A.n.clone().negate();uu=axisBasis(op.weld.from,op.weld.to,op.weld.roll).u;}
    else{origin=V3(need(p,'at'));nrm=V3(p.normal||[0,1,0]).normalize();if(!(nrm.length()>0.5))throw new Error('normal が0');uu=p.up?V3(p.up):(Math.abs(nrm.z)>0.9?new THREE.Vector3(1,0,0):new THREE.Vector3(0,0,1));uu=uu.clone().addScaledVector(nrm,-uu.dot(nrm));if(uu.lengthSq()<1e-9)throw new Error('up が normal と平行');uu.normalize();}
    if(p.rotate)uu.applyAxisAngle(nrm,(+p.rotate)*Math.PI/180);
    const merge=p.merge===undefined?!!op:!!p.merge;if(merge&&!op)throw new Error('merge:true は member を指定したときだけ');
    const shapes=[round?{type:'circle',cx:off[0],cy:off[1],r:w/2}:{type:'rect',x:off[0]-w/2,y:off[1]-h/2,w,h}];
    for(const q of holes)shapes.push({type:'circle',cx:off[0]+q.x,cy:off[1]+q.y,r:q.dia/2});
    const spec={id,member:op?op.weld.id:undefined,end:end||undefined,at:op?undefined:origin.toArray(),normal:op?undefined:nrm.toArray(),up:p.up,width:round?undefined:w,height:round?undefined:h,dia:round?w:undefined,thickness:t,offset:off,rotate:p.rotate||undefined,holes,merge};
    for(const k of Object.keys(spec))if(spec[k]===undefined)delete spec[k];
    const area=(round?Math.PI*(w/2)**2:w*h)-holes.reduce((a,q)=>a+Math.PI*(q.dia/2)**2,0);const vol=area*t;
    const sk=addSketchData('floor',0,shapes);sk.frame={origin:origin.toArray(),n:nrm.toArray(),u:uu.toArray()};registerSketchFrame(sk);sk.name='台座 '+id;
    const body=op?bodies.find(b=>(b.sourceOps||[]).includes(op)):null;if(op&&!body)throw new Error('部材の体が見つからない');
    if(!runOp({type:'extrude',sketchId:sk.id,depth:t,mode:'new',label:'台座 '+id,weld:{kind:'plate',spec:jclone(spec),member:op?op.weld.id:null,end,size:[w,h,t],holes_n:holes.length,hole_dia:holes.length?holes[0].dia:0,area_mm2:area,volume_mm3:vol,merged:merge}}))throw new Error('台座を作れない');
    const plate=bodies[bodies.length-1];plate.name='台座 '+id;
    if(merge){if(!runOp({type:'bodyop',op:'union',bodyIdxs:[idxOf(body),idxOf(plate)],weld:{kind:'plate-merge',member:op.weld.id}}))throw new Error('台座を部材に合体できない');
      const nb=bodyOfOp(op);if(nb&&body&&body.name&&!/^合体/.test(body.name))nb.name=body.name;}
    return{id,member:op?op.weld.id:null,end,size:[round?w:w,h,t],round,holes:holes.length,area_mm2:round?round_(area):round_(area),volume_mm3:round_(vol),mass_g:round_(vol/1000*STEEL_DENSITY),merged:merge,body:merge?bodies.indexOf(bodyOfOp(op)):bodies.indexOf(plate)};}});
function round_(x){return+(+x).toFixed(3);}
// ---- コープ型紙（2026-12-17）-----------------------------------------------------------------------------------------
// b の端を a の外形でくり抜いた切り口を、b の外面に巻き付けた展開形にする。横 = 外周に沿った長さ（0〜外周 = 0〜360°）、縦 = 切り口の深さ。
// 深さ δ は「壁がいちばん長く残る所 = 0」から測った、壁の端の短さ。丸パイプ b が丸パイプ a に直交する時、壁の端は a の軸から
//   y(φ) = √(Ra² − r²sin²φ)（Ra=a の半径, r=b の半径, φ=a の軸の向きから測った角度）。φ=90° で最も a に食い込み（壁が長い・y=√(Ra²−r²)）、φ=0 で最も浅い（y=Ra）。
//   δ(φ) = y(φ) − √(Ra²−r²)。最大深さ（φ=0, 180°）= Ra − √(Ra²−r²)。
function copeCurve(j,opts){
  const opA=memberByName(j.a),opB=memberByName(j.b);const B=memberAxis(opB),A=memberAxis(opA);const tol=Math.max(0.5,Math.min(A.L,B.L)*1e-4);const eB=endOf(opB,j.point,tol);
  if(!eB)throw new Error('b の端が継手の点にない');
  const dOut=eB==='to'?B.n.clone():B.n.clone().negate();const E=V3(opB.weld[eB]);const{u,v}=memberUV(opB);const{def,P}=frameProfile(opB.weld.profile,opB.weld.size);const sh=def.shape(P)[0];
  const round=sh.type==='circle';const hitZ=(x,y)=>{const C=E.clone().addScaledVector(u,x).addScaledVector(v,y);return hitMember(C,dOut,opA).t;};
  let pts=[];// {s,z,deg}
  let Ctot;
  if(round){const r=sh.r;Ctot=Math.PI*2*r;const ax=A.n;const phi0=Math.atan2(ax.dot(v),ax.dot(u));const N=opts.steps; // 山の向き = a の軸を b の断面へ射影した向き（反対向きも山）
    let ph=phi0;let z0=hitZ(r*Math.cos(phi0),r*Math.sin(phi0)),z1=hitZ(r*Math.cos(phi0+Math.PI),r*Math.sin(phi0+Math.PI));
    for(let i=0;i<=N;i++){const a=2*Math.PI*i/N;const x=r*Math.cos(ph+a),y=r*Math.sin(ph+a);pts.push({s:r*a,z:hitZ(x,y),deg:360*i/N});}}
  else{const poly=beadOutline(def,P);const M=opts.edgeSteps;let per=0;const segs=[];for(let i=0;i<poly.length;i++){const k=(i+1)%poly.length;const L=Math.hypot(poly[k][0]-poly[i][0],poly[k][1]-poly[i][1]);segs.push({a:poly[i],b:poly[k],L,s0:per});per+=L;}Ctot=per;
    const all=[];for(const sg of segs){for(let m=0;m<M;m++){const f=m/M;const x=sg.a[0]+(sg.b[0]-sg.a[0])*f,y=sg.a[1]+(sg.b[1]-sg.a[1])*f;all.push({s:sg.s0+sg.L*f,z:hitZ(x,y)});}}
    let im=0;all.forEach((q,i)=>{if(q.z>all[im].z+1e-9)im=i;});const rot=all.slice(im).concat(all.slice(0,im));const s00=rot[0].s;
    pts=rot.map(q=>({s:((q.s-s00)%Ctot+Ctot)%Ctot,z:q.z}));pts.push({s:Ctot,z:pts[0].z});pts.forEach(q=>q.deg=360*q.s/Ctot);
    // 折れ線にまとめる（同じ傾きで続く点を省く）
    const keep=[pts[0]];for(let i=1;i<pts.length-1;i++){const a=keep[keep.length-1],b=pts[i],c=pts[i+1];const cr=(b.s-a.s)*(c.z-a.z)-(b.z-a.z)*(c.s-a.s);if(Math.abs(cr)>1e-7)keep.push(b);}keep.push(pts[pts.length-1]);pts=keep;}
  const zmax=Math.max(...pts.map(q=>q.z));pts.forEach(q=>{q.depth=zmax-q.z;});
  return{pts,Ctot,round,opA,opB,def,P,eB,zmax};}
function xmlEsc(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
reg({id:'frame.cope_template',group:'frame',readonly:true,summary:'コープ（くり抜き）継手の型紙。継手 type=cope の b の端の切り口を、パイプの外面に巻き付けた展開形として DXF と SVG（mm・層 OUTLINE=輪郭 / CENTER=中心線 / DIM=目盛り / NOTE=文字）で返す。横=外周に沿った長さ（0〜外周=0〜360°）、縦=切り口の深さ（壁がいちばん長く残る所=0、そこから短くなるほど大きい。0°は相手パイプの軸の方向＝いちばん浅い所で深さは最大）。丸パイプは円筒どうしの交線の式、角パイプは直線の折れ線。型紙に 部材名・外径・肉厚・相手の外径・交差角を書く。保存先は返さず、文字列（dxf / svg）を返す（画面ではダウンロード）',
  params:{a:'継手の a（相手の部材）',b:'継手の b（切る部材）',format:'dxf|svg|both（既定 both）',steps:'丸パイプの分割数（既定72=5度ごと）',margin:'型紙の縁の高さ mm（既定20）'},example:{a:'P',b:'Q',format:'both'},
  run(p){const a=String(need(p,'a')),b=String(need(p,'b'));const j=jointSpecs().find(x=>x.type==='cope'&&x.a===a&&x.b===b);if(!j)throw new Error('cope の継手 '+a+'→'+b+' が無い（a=相手, b=切る部材）。先に frame.joint{type:"cope",a,b,point}');
    const steps=p.steps===undefined?72:Math.max(8,Math.floor(+p.steps));const margin=p.margin===undefined?20:+p.margin;const fmt=p.format===undefined?'both':String(p.format);if(!['dxf','svg','both'].includes(fmt))throw new Error('format は dxf|svg|both');
    const cv=copeCurve(j,{steps,edgeSteps:24});const{pts,Ctot,round,opA,opB,def,P}=cv;const dmax=Math.max(...pts.map(q=>q.depth));
    const bbB=def.bbox(P),sA=frameProfile(opA.weld.profile,opA.weld.size);const bbA=sA.def.bbox(sA.P);
    const tB=P.t!==undefined?P.t:0;const outerB=round?bbB[0]:bbB.join('×');const outerA=isRoundProfile(opA.weld.profile)?'φ'+bbA[0]:bbA.join('×');
    const ang=Math.acos(Math.min(1,Math.abs(memberAxis(opA).n.dot(memberAxis(opB).n))))*180/Math.PI;
    const top=dmax+margin;const ents=[];
    const curve=pts.map(q=>[q.s,q.depth]);ents.push({t:'poly',closed:true,layer:'OUTLINE',pts:curve.concat([[Ctot,top],[0,top]])});
    for(const f of[0,0.25,0.5,0.75,1])ents.push({t:'poly',closed:false,layer:'CENTER',pts:[[Ctot*f,-6],[Ctot*f,top+6]]});
    ents.push({t:'poly',closed:false,layer:'CENTER',pts:[[-6,0],[Ctot+6,0]]});
    const ry=-12;ents.push({t:'poly',closed:false,layer:'DIM',pts:[[0,ry],[Ctot,ry]]});
    for(let x=0;x<=Ctot+1e-9;x+=10){const big=Math.round(x)%50===0;ents.push({t:'poly',closed:false,layer:'DIM',pts:[[x,ry],[x,ry-(big?5:3)]]});if(big)ents.push({t:'text',layer:'DIM',p:[x,ry-10],h:3,s:String(Math.round(x)),anchor:'middle'});}
    for(const[f,l]of[[0,'0°'],[0.25,'90°'],[0.5,'180°'],[0.75,'270°'],[1,'360°']])ents.push({t:'text',layer:'DIM',p:[Ctot*f,ry-18],h:3.5,s:l,anchor:'middle'});
    ents.push({t:'text',layer:'DIM',p:[Ctot/4,dmax+3],h:3.5,s:'最大深さ '+dmax.toFixed(2)+' mm',anchor:'middle'});
    const lines=['コープ型紙  部材 '+b+'（相手 '+a+'）','外径 '+(round?'φ'+outerB:outerB)+'  肉厚 '+(tB?tB:'-')+' mm','相手の外径 '+outerA+'  交差角 '+ang.toFixed(1)+'°','外周 '+Ctot.toFixed(2)+' mm  最大深さ '+dmax.toFixed(2)+' mm'];
    lines.forEach((s,i)=>ents.push({t:'text',layer:'NOTE',p:[0,top+12+(lines.length-1-i)*6],h:4,s,anchor:'start'}));
    const res={a,b,pipe_round:round,circumference_mm:round_(Ctot),max_depth_mm:round_(dmax),angle_deg:round_(ang),outer_b:round?bbB[0]:bbB,thickness_b:tB||null,outer_a:isRoundProfile(opA.weld.profile)?bbA[0]:bbA,points:pts.length,
      depth_at_deg:pts.filter(q=>[0,90,180,270,360].some(d=>Math.abs(q.deg-d)<1e-6)).map(q=>({deg:round_(q.deg),depth_mm:round_(q.depth)})),
      curve:curve.map(q=>[round_(q[0]),round_(q[1])]),layers:{OUTLINE:'輪郭（切り口の曲線と型紙の外枠）',CENTER:'中心線（0・90・180・270・360°の線と、深さ0の基準線）',DIM:'目盛り（10mmごと・角度）',NOTE:'部材名・外径・肉厚・相手の外径・交差角'},note:'展開図の左右の端（0°と360°）は同じ線。0°は相手パイプの軸の方向（切り口がいちばん浅く、深さが最大）。深さ0＝壁がいちばん長く残る所'};
    if(fmt==='dxf'||fmt==='both'){const dxf=window.CK_DRAW.dxfWrite({entities:ents});res.dxf=dxf.dxf;res.dxfInfo={counts:dxf.counts,layers:dxf.layers,extents:dxf.extents};res.filename='cope_'+a+'_'+b+'.dxf';}
    if(fmt==='svg'||fmt==='both'){const x0=-10,x1=Ctot+10,y0=-40,y1=top+40;const fy=(y)=>(top+12+24-y);const W=x1-x0,H=y1-y0;const Y=(y)=>(y1-y);
      const g={OUTLINE:[],CENTER:[],DIM:[],NOTE:[]};
      for(const e of ents){if(e.t==='poly'){const d=e.pts.map((q,i)=>(i?'L':'M')+q[0].toFixed(3)+' '+Y(q[1]).toFixed(3)).join(' ')+(e.closed?' Z':'');
          g[e.layer].push('<path d="'+d+'" fill="none" stroke="'+(e.layer==='OUTLINE'?'#111':e.layer==='CENTER'?'#d33':'#06c')+'" stroke-width="'+(e.layer==='OUTLINE'?0.6:0.25)+'"'+(e.layer==='CENTER'?' stroke-dasharray="6 2 1 2"':'')+'/>');}
        else g[e.layer].push('<text x="'+e.p[0].toFixed(3)+'" y="'+Y(e.p[1]).toFixed(3)+'" font-size="'+e.h+'" text-anchor="'+(e.anchor==='middle'?'middle':'start')+'" fill="'+(e.layer==='NOTE'?'#222':'#06c')+'" font-family="sans-serif">'+xmlEsc(e.s)+'</text>');}
      res.svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="'+x0+' '+(0)+' '+W.toFixed(3)+' '+H.toFixed(3)+'" width="'+W.toFixed(1)+'mm" height="'+H.toFixed(1)+'mm" data-unit="mm">'+Object.keys(g).map(k=>'<g id="'+k+'" data-layer="'+k+'">'+g[k].join('')+'</g>').join('')+'</svg>';}
    return res;}});
// ---- 図面: 断面図・DXF（drawing-core.js の CK_DRAW を使う）-----------------------------------
function drawBodies(sel){
  const list=(Array.isArray(sel)&&sel.length)?sel.map(bodyOf):bodies.filter(b=>b.mesh&&b.mesh.visible);
  if(!list.length)throw new Error('図面にする体が無い');return list;}
function bodyWorldTris(b){ // 世界座標の三角形の頂点列（平らな配列）
  b.mesh.updateMatrixWorld(true);const g=b.mesh.geometry,pa=g.getAttribute('position'),ix=g.index,m=b.mesh.matrixWorld;const v=new THREE.Vector3();const out=[];
  const push=(i)=>{v.fromBufferAttribute(pa,i).applyMatrix4(m);out.push(v.x,v.y,v.z);};
  if(ix){for(let i=0;i<ix.count;i++)push(ix.getX(i));}else{for(let i=0;i<pa.count;i++)push(i);}
  return out;}
const FMT_DESC='svg(既定)|dxf|both|none（none は面積などの数だけ）';
reg({id:'drawing.section',group:'drawing',readonly:true,summary:'断面図。体を平面で切り、切り口の輪郭・ハッチング・全体寸法・穴の直径・断面積（mm2）を出す。平面は axis(x|y|z)+at、または origin+normal。見る向きは法線の側から（flip で反対）。体の数と面積は返り値、図は svg / dxf で返す',
  params:{axis:'x|y|z（切る平面の法線の軸）',at:'その軸の位置 mm（省略=体の外接箱の中心）',origin:'[x,y,z]（axis の代わり）',normal:'[x,y,z]（axis の代わり。この側から見る）',flip:'bool 反対側から見る',bodies:'体のリスト（省略=見えている体）',hatchAngle:'度(既定45)',hatchSpacing:'紙の上の間隔 mm(既定3)',hatch:'false でハッチなし',paper:'A4(既定)|A3',scale:'尺度 例 2 / 0.5（省略=紙に入る規格尺度）',label:'断面の名前(既定 A-A)',format:FMT_DESC},
  example:{axis:'y',at:10},
  run(p){if(!window.CK_DRAW)throw new Error('図面の核(CK_DRAW)が読み込まれていない');
    const list=drawBodies(p.bodies);const fmt=p.format||'svg';
    let fr;
    if(p.origin||p.normal){fr=CK_DRAW.planeFrame(need(p,'origin').map(Number),need(p,'normal').map(Number));if(p.flip)fr=CK_DRAW.planeFrame(fr.o,fr.n.map(x=>-x));}
    else{const axis=String(need(p,'axis')).toLowerCase();const bb=new THREE.Box3();for(const b of list){b.mesh.updateMatrixWorld(true);bb.union(new THREE.Box3().setFromObject(b.mesh));}
      const k=['x','y','z'].indexOf(axis);if(k<0)throw new Error('axis は x|y|z');const c=bb.getCenter(new THREE.Vector3()).toArray();fr=CK_DRAW.axisPlane(axis,num(p.at,c[k]),!!p.flip);}
    const meshes=list.map(b=>({name:b.name||'体',pos:bodyWorldTris(b)}));
    const sec=CK_DRAW.sectionOf(meshes,fr);
    const per=sec.bodies.map(b=>({name:b.name,area_mm2:round(b.area,3),loops:b.loops.length,holes:b.loops.filter(l=>l.kind==='hole').length,openChains:b.open,centroid:b.centroid?b.centroid.map(x=>round(x,3)):null}));
    const res={plane:{origin:fr.o.map(x=>round(x,4)),normal:fr.n.map(x=>round(x,4)),u:fr.u.map(x=>round(x,4)),v:fr.v.map(x=>round(x,4))},area_mm2:round(sec.area,3),bodies:per,
      note:'u=切る面を見て右、v=上。穴は入れ子の深さで判定。体の面が曲面でも、メッシュ（円は64角形）を切るので、円の面積は理論より約0.2%小さい'};
    if(sec.area===0){res.empty=true;return res;}
    if(fmt==='none')return res;
    const label=p.label||'A-A';const note='\u5207\u65AD\u9762 \u539F\u70B9('+fr.o.map(x=>round(x,2)).join(', ')+') \u6CD5\u7DDA('+fr.n.map(x=>round(x,2)).join(', ')+') \u3092\u898B\u308B\u5074';
    const r=CK_DRAW.sectionSvg(sec,{paper:p.paper,scale:p.scale,hatch:p.hatch,hatchAngle:p.hatchAngle,hatchSpacing:p.hatchSpacing,label,note});
    res.scale=r.scaleLabel;res.paper=r.paper;res.size_mm=[round(r.bbox.w,3),round(r.bbox.h,3)];res.hatchLines=r.hatchLines;res.holeDimensions=r.holes;
    if(fmt==='svg'||fmt==='both')res.svg=r.svg;
    if(fmt==='dxf'||fmt==='both'){const d=CK_DRAW.svgToDxf(r.svg);res.dxf=d.dxf;res.dxfInfo={counts:d.counts,layers:d.layers,extents:d.extents};}
    return res;}});
function drawingResult(r,p,kind){
  if(!r)throw new Error('図面にする体が無い');const fmt=p.format||'svg';const o={kind,scale:r.meta.scale,paper:r.meta.paper,front:r.meta.front||null,bbox_mm:r.meta.dims,partsTotal:r.meta.partsTotal,holeTable:r.meta.hole||null,extraViews:r.meta.extraViews||null};
  if(fmt==='svg'||fmt==='both')o.svg=r.svg;
  if(fmt==='dxf'||fmt==='both'){const d=CK_DRAW.svgToDxf(r.svg);o.dxf=d.dxf;o.dxfInfo={counts:d.counts,layers:d.layers,extents:d.extents,unit:'mm（紙の上の寸法。尺度 '+r.meta.scale+'）'};}
  return o;}
reg({id:'drawing.sixview',group:'drawing',readonly:true,summary:'六面図（第三角法の正面・背面・左右・上・下＋寸法・中心線・部品表）。format で SVG と DXF（R12・mm・層分け: OUTLINE/INTERNAL/HIDDEN/CENTER/DIM/CALLOUT/TABLE/NOTE/FRAME）を選ぶ。向きは project.front の宣言に従う',
  params:{format:FMT_DESC,paper:'A3(既定)|A4',pose:'current(いまの姿勢)|省略(基準姿勢)',front:'+z|-z|+x|-x',dimStyle:'穴の位置寸法の方式 baseline(基準寸法・既定)|chain(直列寸法)|ordinate(座標寸法)'},example:{format:'dxf'},
  run(p){if(!window.CK_DRAW)throw new Error('CK_DRAW が無い');return drawingResult(buildSixViewDrawing({paper:p.paper,pose:p.pose,front:p.front,dimStyle:p.dimStyle}),p,'sixview');}});
function faceAreaOf(f){try{const g=new OCCT.GProp_GProps_1();try{OCCT.BRepGProp.SurfaceProperties_1(f.face,g,false,false);return g.Mass();}finally{g.delete();}}catch(e){return 1;}}
// 補助投影を「傾いた平面ぜんぶ」で出す: 軸に揃っていない平面（法線が x/y/z どれにも沿わない）のうち、親の図でエッジオンになる面（法線の成分のどれかが0）を、法線ごとにまとめる。面積の大きい順
function auxAutoSpecs(o){
  o=o||{};const max=Math.max(1,Math.min(8,Math.round(num(o.max,4))));const cand=o.body!==undefined?[bodyOf(o.body)]:bodies;const groups=[];
  for(const b of cand){if(!b.occtShape)continue;for(const f of (b.occtFaces||[])){
    if(!f.planar||!f.center||!f.normal)continue;const n=f.normal.clone().normalize(),c=[Math.abs(n.x),Math.abs(n.y),Math.abs(n.z)];
    if(Math.max(...c)>=0.99999)continue;                 // 正面・上面・側面のどれかにそのまま写る面は要らない
    if(!o.all&&Math.min(...c)>1e-4)continue;             // どの親の図でもエッジオンにならない斜め面は、all:true のときだけ
    const a=faceAreaOf(f);let g=groups.find(q=>q.n.dot(n)>=0.9998);if(!g){g={n,area:0,faces:0,best:null};groups.push(g);}
    g.area+=a;g.faces++;if(!g.best||a>g.best.area)g.best={area:a,center:f.center.clone()};}}
  groups.sort((x,y)=>y.area-x.area);
  return groups.slice(0,max).map(g=>({normal:g.n.toArray().map(v=>round(v,6)),at:g.best.center.toArray().map(v=>round(v,4)),_faces:g.faces,_area:round(g.area,2)}));
}
function resolveAuxSpecs(list){ // aux を補助投影の指定の並びにする。face:[x,y,z]（面の上の点）→その面の外向き法線 / faces:[点,...]→面ごと（同じ向きは1つ）/ 'auto'・{auto:true,max}→傾いた平面を全部
  if(list==='auto')list=[{auto:true}];else if(list&&!Array.isArray(list)&&typeof list==='object')list=[list];
  if(!Array.isArray(list))return undefined;
  const out=[];const dup=(n)=>out.some(q=>Array.isArray(q.normal)&&new THREE.Vector3().fromArray(q.normal).normalize().dot(n)>=0.9998);
  for(const a of list){
    if(a&&a.auto){for(const q of auxAutoSpecs(a)){const n=new THREE.Vector3().fromArray(q.normal);if(dup(n))continue;const o2=Object.assign({},q);delete o2._faces;delete o2._area;if(a.dimStyle)o2.dimStyle=a.dimStyle;if(a.scale)o2.scale=a.scale;out.push(o2);}continue;}
    if(a&&Array.isArray(a.faces)&&!a.normal){for(const pt of a.faces){const f=pickFace(pt,a.body,a.tol);if(!f.f.planar)throw new Error('補助投影の面は平らな面だけ（曲面は inspect.faces で平面を選ぶ）');
      const n=f.f.normal.clone().normalize();if(dup(n))continue;const o2={normal:n.toArray(),at:pt};if(a.dimStyle)o2.dimStyle=a.dimStyle;if(a.scale)o2.scale=a.scale;out.push(o2);}continue;}
    if(a&&a.face&&!a.normal){const f=pickFace(a.face,a.body,a.tol);if(!f.f.planar)throw new Error('補助投影の面は平らな面だけ（曲面は inspect.faces で平面を選ぶ）');
      out.push(Object.assign({},a,{normal:f.f.normal.clone().normalize().toArray(),at:a.at||a.face}));continue;}
    out.push(a);}
  return out;}
window.__ckResolveAux=resolveAuxSpecs;
reg({id:'drawing.aux_auto',group:'drawing',readonly:true,summary:'補助投影にできる「傾いた平面」の一覧（法線ごとにまとめ、面積の大きい順）。drawing.threeview / drawing.sheets の aux:"auto" が出す面と同じ。何が出るか先に見る用',
  params:{max:'最大件数(既定4, 上限8)',all:'true で、どの親の図でもエッジオンにならない斜め面も入れる',body:'体'},example:{},
  run(p){const l=auxAutoSpecs(p);return{count:l.length,faces:l.map((q,i)=>({label:String.fromCharCode(65+i),normal:q.normal,at:q.at,faces:q._faces,area_mm2:q._area}))};}});
function revisionNext(){const used=new Set(drawingRevisions.map(r=>r.rev));for(let i=0;i<26;i++){const l=String.fromCharCode(65+i);if(!used.has(l))return l;}throw new Error('改訂は26件まで（A〜Z）');}
const TPL_FIELDS=['company','drawingNo','material','finish','designer','checker','approver'];
reg({id:'drawing.template_list',group:'drawing',readonly:true,summary:'図面のテンプレートの一覧（standard=今までの題欄 / simple=ロゴつきの題欄 / jis=図番・材質・表面処理・設計・検図・承認・投影法・ロゴ＋中心マーク・区画）',params:{},example:{},
  run(){return{current:drawingTemplate.name,templates:Object.entries(CADTPL).map(([k,v])=>({name:k,title_block_height_mm:v.h,label:v.label})),fields:TPL_FIELDS};}});
reg({id:'drawing.template_set',group:'drawing',summary:'図面のテンプレートを選び、題欄の項目（会社・図番・材質・表面処理・設計・検図・承認）を決める。三面図・六面図・ビューのシートの全部に使われ、プロジェクトに保存される。fields は渡した項目だけ変わる（"" で消す）',
  params:{name:'standard|simple|jis（省略=いまのまま）',fields:'{company,drawingNo,material,finish,designer,checker,approver}'},example:{name:'jis',fields:{drawingNo:'KC-001',material:'A5052',designer:'作成者'}},
  run(p){if(p.name!==undefined){const n=String(p.name);if(!CADTPL[n])throw new Error('name は '+Object.keys(CADTPL).join('/'));drawingTemplate.name=n;}
    if(p.fields!==undefined){if(!p.fields||typeof p.fields!=='object'||Array.isArray(p.fields))throw new Error('fields は {項目: 文字}');
      for(const [k,v] of Object.entries(p.fields)){if(!TPL_FIELDS.includes(k))throw new Error('項目「'+k+'」は無い。使える項目: '+TPL_FIELDS.join(', '));const sv=String(v).slice(0,60);if(sv)drawingTemplate.fields[k]=sv;else delete drawingTemplate.fields[k];}}
    return{name:drawingTemplate.name,fields:Object.assign({},drawingTemplate.fields),logo:!!drawingTemplate.logo,title_block_height_mm:cadTplH()};}});
reg({id:'drawing.template_get',group:'drawing',readonly:true,summary:'いまの図面のテンプレート・題欄の項目・ロゴの有無',params:{},example:{},
  run(){return{name:drawingTemplate.name,fields:Object.assign({},drawingTemplate.fields),logo:drawingTemplate.logo?{mime:drawingTemplate.logo.mime,bytes:Math.floor(drawingTemplate.logo.data.length*3/4)}:null,title_block_height_mm:cadTplH()};}});
reg({id:'drawing.logo_set',group:'drawing',summary:'題欄のロゴを決める。PNG・JPEG・SVG（base64 か、svg なら文字列）。300KB まで。ロゴは simple と jis の題欄に出る（standard に出すなら先に template_set で simple か jis に）。SVG は script・イベント属性・外部参照があると断る',
  params:{base64:'PNG/JPEG/SVG の中身を base64 にした文字列',svg:'SVG の文字列（base64 の代わり）',mime:'image/png|image/jpeg|image/svg+xml（省略=中身から判定）'},example:{svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>'},
  run(p){let u8,mime=p.mime?String(p.mime):null;
    if(typeof p.svg==='string'){u8=MIO().utf8encode(p.svg);mime='image/svg+xml';}
    else if(typeof p.base64==='string')u8=MIO().b64decode(p.base64);else throw new Error('base64 か svg を渡す');
    if(u8.length>300000)throw new Error('ロゴは300KBまで');
    if(!mime){mime=(u8[0]===0x89&&u8[1]===0x50)?'image/png':(u8[0]===0xFF&&u8[1]===0xD8)?'image/jpeg':/<svg[\s>]/i.test(MIO().utf8decode(u8.subarray(0,Math.min(u8.length,2000))))?'image/svg+xml':null;}
    if(!['image/png','image/jpeg','image/svg+xml'].includes(mime))throw new Error('PNG・JPEG・SVG だけ');
    if(mime==='image/png'&&!(u8[0]===0x89&&u8[1]===0x50&&u8[2]===0x4E&&u8[3]===0x47))throw new Error('PNG として読めない');
    if(mime==='image/jpeg'&&!(u8[0]===0xFF&&u8[1]===0xD8))throw new Error('JPEG として読めない');
    if(mime==='image/svg+xml'){const t=MIO().utf8decode(u8);if(!/<svg[\s>]/i.test(t))throw new Error('SVG として読めない');if(/<script|<foreignObject|\son[a-z]+\s*=|javascript:|href\s*=\s*["']?(?!#)(https?:|\/\/|file:)/i.test(t))throw new Error('SVG に script・イベント属性・外部参照は使えない');}
    drawingTemplate.logo={mime,data:MIO().b64encode(u8)};
    return{mime,bytes:u8.length,template:drawingTemplate.name,note:drawingTemplate.name==='standard'?'ロゴは standard の題欄には出ない。template_set で simple か jis にする':'題欄の左のロゴ欄に出る'};}});
reg({id:'drawing.logo_clear',group:'drawing',summary:'題欄のロゴを消す',params:{},example:{},run(){const had=!!drawingTemplate.logo;drawingTemplate.logo=null;return{cleared:had};}});
reg({id:'drawing.revision_add',group:'drawing',summary:'図面の改訂表に1行足す（記号は A,B,… を自動。日付の既定は今日）。改訂表は三面図・六面図・ビューのシートの右上と、題欄の上の「改訂」欄に出る。プロジェクトに保存される',
  params:{desc:'改訂の内容（80文字まで）',rev:'記号（省略=次の英字）',date:'YYYY-MM-DD（省略=今日）',by:'担当（20文字まで）'},example:{desc:'穴径を8から10へ',by:'作成者'},
  run(p){const desc=String(need(p,'desc')).trim();if(!desc||desc.length>80)throw new Error('desc は1〜80文字');if(drawingRevisions.length>=26)throw new Error('改訂は26件まで');
    const rev=p.rev?String(p.rev).trim():revisionNext();if(!rev||rev.length>4)throw new Error('rev は1〜4文字');if(drawingRevisions.some(r=>r.rev===rev))throw new Error('改訂「'+rev+'」はもうある');
    const date=p.date?String(p.date).trim().slice(0,10):new Date().toISOString().slice(0,10);if(!/^\d{4}-\d{2}-\d{2}$/.test(date))throw new Error('date は YYYY-MM-DD');
    drawingRevisions.push({rev,date,desc,by:String(p.by||'').slice(0,20)});return{rev,date,count:drawingRevisions.length};}});
reg({id:'drawing.revision_list',group:'drawing',readonly:true,summary:'図面の改訂表（記号・日付・内容・担当）',params:{},example:{},
  run(){return{count:drawingRevisions.length,revisions:drawingRevisions.map(r=>Object.assign({},r)),latest:drawingRevisions.length?drawingRevisions[drawingRevisions.length-1].rev:null};}});
reg({id:'drawing.revision_remove',group:'drawing',summary:'改訂表から1行消す（rev 省略=いちばん新しい行）',params:{rev:'記号'},example:{rev:'B'},
  run(p){const i=p.rev?drawingRevisions.findIndex(r=>r.rev===String(p.rev)):drawingRevisions.length-1;if(i<0)throw new Error('その改訂は無い');const r=drawingRevisions.splice(i,1)[0];return{removed:r.rev,count:drawingRevisions.length};}});
reg({id:'drawing.sheets',group:'drawing',readonly:true,summary:'複数シートの図面。1枚目=三面図、include に six を足すと六面図のシートも。sections・details・aux（補助投影）・flats（展開図）があると、それらを並べた「ビューのシート」が付き、1枚目には切断線・円・矢視だけが入る。どのシートにも改訂表と「シート n/m」が入る。format で svg と dxf を選ぶ（シートごとに返る）',
  params:{format:FMT_DESC,paper:'A3(既定)|A4',include:'["three","six"]（既定 three）',sections:'drawing.threeview と同じ',details:'同じ',aux:'同じ',flats:'同じ',dimStyle:'baseline|chain|ordinate',holeDims:'bool',pose:'current|省略',front:'+z|-z|+x|-x'},example:{sections:[{axis:'x'}],aux:[{face:[10,5,0]}]},
  run(p){if(!window.CK_DRAW)throw new Error('CK_DRAW が無い');const fmt=p.format||'svg';
    const set=buildDrawingSet({paper:p.paper,pose:p.pose,front:p.front,sections:p.sections,details:p.details,aux:resolveAuxSpecs(p.aux),flats:p.flats,dimStyle:p.dimStyle,holeDims:p.holeDims,include:p.include});if(!set)throw new Error('図面にする体が無い');
    return{total:set.total,revisions:set.revisions,sheets:set.sheets.map(x=>{const o={no:x.no,kind:x.kind,title:x.title,sheet:x.meta.sheet,extraViews:x.meta.extraViews||(x.kind==='views'?{sections:x.meta.sections,details:x.meta.details,aux:x.meta.aux,flats:x.meta.flats}:null)};
      if(fmt==='svg'||fmt==='both')o.svg=x.svg;if(fmt==='dxf'||fmt==='both'){const d=CK_DRAW.svgToDxf(x.svg);o.dxf=d.dxf;o.dxfInfo={counts:d.counts,layers:d.layers,extents:d.extents};}return o;})};}});
reg({id:'drawing.threeview',group:'drawing',readonly:true,summary:'三面図（正面・上面・右側面＋部品ごとの寸法・部品表）。format で SVG と DXF を選ぶ。向きは project.front の宣言に従う。sections で断面ビュー（切断線つき・ハッチ）、details で詳細ビュー（円で囲んだ部分の拡大）を同じシートの右の列に足せる',
  params:{format:FMT_DESC,paper:'A3(既定)|A4',pose:'current|省略',front:'+z|-z|+x|-x',
    sections:'[{axis:"x|y|z",at:mm(省略=中心),flip,label,scale} | {origin:[x,y,z],normal:[x,y,z],label}] 断面ビュー。平面が真横に見える図に切断線（一点鎖線・両端の太線・見る向きの矢印・記号）を描く',
    details:'[{view:"front|top|right",center:[x,y,z],radius:mm,scale,label}] 詳細ビュー。親の図に細い円と記号、拡大図は規格尺度で円ごと切り出す',
    aux:'[{normal:[x,y,z]|face:[x,y,z]|faces:[[x,y,z],...],auto:true,max,at,up,scale,label}] 補助投影ビュー。斜めの面に正対して見た図（normal=面の外向きの法線、face=その面の上の点なら法線を面から読む、faces=面の上の点を複数→面ごとに1つ（同じ向きはまとめる）、auto=傾いた平面を全部（面積の大きい順に max 個、既定4）。文字列 "auto" だけでもよい）。親の図に矢視（矢印と記号）を描く',flats:'[{spec,overrides,scale,label}] 展開図ビュー（板金）。spec 省略=直近に sheetmetal.build で作った板金',
    dimStyle:'穴の位置寸法の方式 baseline(基準寸法)|chain(直列寸法)|ordinate(座標寸法)。指定すると上面図・正面図の穴に位置寸法が付く',holeDims:'true で穴の位置寸法を基準寸法で付ける'},
  example:{sections:[{axis:'x'}],details:[{view:'front',center:[0,10,0],radius:15}]},
  run(p){if(!window.CK_DRAW)throw new Error('CK_DRAW が無い');return drawingResult(buildThreeViewDrawing({paper:p.paper,pose:p.pose,front:p.front,sections:p.sections,details:p.details,aux:resolveAuxSpecs(p.aux),flats:p.flats,dimStyle:p.dimStyle,holeDims:p.holeDims}),p,'threeview');}});
reg({id:'drawing.holes',group:'drawing',readonly:true,summary:'図面の穴の表（記号 A,B,… ・仕様 Ø/ねじ/貫通/深さ/座ぐり・数量・世界座標の位置）。三面図・六面図の穴の表と同じ集計',
  params:{paper:'A3(既定)|A4'},example:{},
  run(p){if(!window.CK_DRAW)throw new Error('CK_DRAW が無い');const r=buildThreeViewDrawing({paper:p.paper});if(!r)throw new Error('図面にする体が無い');return Object.assign({count:(r.meta.hole.holes||[]).length,note:'位置は穴の面の中心（世界座標 mm）。仕様が同じ穴は同じ記号'},r.meta.hole);}});
// 骨組みのまとめ作り（画面の「四角いフレーム」「箱フレーム」と同じ。AI も1命令で作れる）と、いまの部材の一覧
function frameThick(profile,size){const{def,P}=frameProfile(profile,size);const[bw,bh]=def.bbox(P);return{bw,bh};}
function frameRun(id,p){return REG.get(id).run(p);}
function frameRectMembers(prefix,x,y,z,width,depth,profile,size,roll){
  const{bw}=frameThick(profile,size);if(!(width>2*bw&&depth>2*bw))throw new Error('幅と奥行は断面の幅('+bw+')の2倍より大きく');
  const c0=[x+bw/2,y,z+bw/2],c1=[x+width-bw/2,y,z+depth-bw/2];const pts=[[c0[0],y,c0[2]],[c1[0],y,c0[2]],[c1[0],y,c1[2]],[c0[0],y,c1[2]]];const names=[0,1,2,3].map(i=>prefix+(i+1));
  for(let i=0;i<4;i++)frameRun('frame.member',{id:names[i],profile,size,from:pts[i],to:pts[(i+1)%4],roll});
  for(let i=0;i<4;i++)frameRun('frame.joint',{type:'mitre',a:names[i],b:names[(i+1)%4],point:pts[(i+1)%4]});
  return{names,pts};}
reg({id:'frame.rect',group:'frame',summary:'四角い枠（4部材・4つの角を留め）をまとめて作る。x,z は枠の外側の隅、width(X方向)・depth(Z方向)は外寸、y は部材の中心線の高さ。profile と size は frame.member と同じ',
  params:{id:'部材名の頭(既定 R。R1〜R4)',x:'外側の隅 X',y:'中心線の高さ Y',z:'外側の隅 Z',width:'外寸 X方向',depth:'外寸 Z方向',profile:Object.keys(FRAME_PROFILES).join('|'),size:'断面の寸法',roll:'度'},
  example:{width:600,depth:400,profile:'sqtube',size:{w:40,t:3}},
  run(p){const prefix=String(p.id||'R');const r=frameRectMembers(prefix,num(p.x,0),num(p.y,0),num(p.z,0),+need(p,'width'),+need(p,'depth'),need(p,'profile'),p.size,num(p.roll,0));
    try{fitView();}catch(_){}return{members:r.names,corners:r.pts,note:'外寸 '+p.width+' x '+p.depth+' の枠。中心線の長さは frame.cutlist'};}});
reg({id:'frame.box',group:'frame',summary:'直方体の骨組み（下の枠・上の枠・4本の柱）をまとめて作る。x,y,z は外側の隅、width(X)・height(Y)・depth(Z)は外寸。枠の角は留め、柱は枠に突き合わせ（溶接表に載る）。柱は枠の面にぴたり当たる（干渉なし）',
  params:{id:'部材名の頭(既定 B)',x:'',y:'',z:'',width:'外寸 X',height:'外寸 Y(上下)',depth:'外寸 Z',profile:Object.keys(FRAME_PROFILES).join('|'),size:'断面の寸法'},
  example:{width:600,height:500,depth:400,profile:'sqtube',size:{w:40,t:3}},
  run(p){const id=String(p.id||'B'),x=num(p.x,0),y=num(p.y,0),z=num(p.z,0),W=+need(p,'width'),Hh=+need(p,'height'),D=+need(p,'depth');const profile=need(p,'profile');
    const{bh}=frameThick(profile,p.size);if(!(Hh>2*bh+1))throw new Error('height は断面の高さ('+bh+')の2倍より大きく');
    const yb=y+bh/2,yt=y+Hh-bh/2;
    const lo=frameRectMembers(id+'-下',x,yb,z,W,D,profile,p.size,num(p.roll,0)),hi=frameRectMembers(id+'-上',x,yt,z,W,D,profile,p.size,num(p.roll,0));
    const cols=[];
    for(let i=0;i<4;i++){const cx=lo.pts[i][0],cz=lo.pts[i][2],name=id+'-柱'+(i+1);
      frameRun('frame.member',{id:name,profile,size:p.size,from:[cx,yb+bh/2,cz],to:[cx,yt-bh/2,cz]});cols.push(name);
      frameRun('frame.joint',{type:'butt',a:lo.names[i],b:name,point:[cx,yb+bh/2,cz]});frameRun('frame.joint',{type:'butt',a:hi.names[i],b:name,point:[cx,yt-bh/2,cz]});}
    try{fitView();}catch(_){}return{lower:lo.names,upper:hi.names,columns:cols,note:'外寸 '+W+' x '+Hh+' x '+D};}});
reg({id:'frame.list',group:'frame',readonly:true,summary:'いまの骨組みの部材・継手・端板・ガセットの一覧（画面の部材表と同じ元データ）。部材ごとに名前・断面・始点終点・長さ・体の番号',
  params:{},example:{},
  run(){const mem=weldMembers().map(op=>{const A=memberAxis(op);const b=bodies.find(x=>(x.sourceOps||[]).includes(op));const r={id:op.weld.id,profile:op.weld.profile,size:op.weld.size,from:op.weld.from,to:op.weld.to,roll:op.weld.roll||0,length_mm:round(A.L,3),body:b?bodies.indexOf(b):null};if(op.weld.std)r.std=op.weld.std;if(op.weld.trims)r.trims=op.weld.trims.map(t=>({end:t.end,mode:t.mode,targets:t.targets}));return r;});
    const seen=new Set(),joints=[];const add=(w)=>{const k=w.type+'|'+w.a+'|'+w.b+'|'+(w.point||[]).join(',');if(seen.has(k))return;seen.add(k);joints.push({type:w.type,a:w.a,b:w.b,point:w.point});};
    for(const o of activeOps().filter(o=>o.weld&&o.weld.kind==='joint'))add(o.weld);for(const m of weldMembers())for(const j of (m.weld.joints||[]))add(j);
    const caps=activeOps().filter(o=>o.weld&&o.weld.kind==='cap').map(o=>({member:o.weld.member,end:o.weld.end,thickness:o.weld.thickness}));
    const gussets=activeOps().filter(o=>o.weld&&o.weld.kind==='gusset').map(o=>({points:o.weld.points,thickness:o.weld.thickness,area_mm2:round(o.weld.area_mm2,1)}));
    const R={members:mem,joints,caps,gussets,count:mem.length};
    const plates=activeOps().filter(o=>o.weld&&o.weld.kind==='plate').map(o=>({id:o.weld.spec.id,member:o.weld.member,end:o.weld.end,size:o.weld.size,holes:o.weld.holes_n,merged:o.weld.merged}));if(plates.length)R.plates=plates;
    const beads=activeOps().filter(o=>o.weld&&o.weld.kind==='bead').map(o=>({id:o.weld.spec.id,a:o.weld.spec.a,b:o.weld.spec.b,kind:o.weld.spec.kind,leg_mm:o.weld.spec.leg,symbol:o.weld.res&&o.weld.res.symbol}));if(beads.length)R.beads=beads;
    return R;}});
// ---- AI入口の穴埋め（画面にあって命令に無かった機能）-----------------------------------------------
const skById=(id)=>{const sk=id===undefined?sketches[sketches.length-1]:sketches.find(s=>s.id===id);if(!sk)throw new Error('スケッチ「'+id+'」が無い。いまのスケッチ: '+sketches.map(s=>s.id).join(', '));return sk;};
const bodyList=(p,key)=>{const v=p[key||'bodies']!==undefined?p[key||'bodies']:(p.body!==undefined?[p.body]:undefined);if(v===undefined)return[bodyOf(undefined)];return(Array.isArray(v)?v:[v]).map(bodyOf);};
const lastBody=()=>bodies[bodies.length-1];
// ---- 有機ボディ（背骨＋超楕円断面）。丸いスライム・芋形。画面の「有機ボディ」と同じ計算（ckOrganicKeys・coreOrganic）
function meshVolumeOf(b){const w=cadWorldTris(b);let v=0;for(let i=0;i+8<w.length;i+=9){v+=(w[i]*(w[i+4]*w[i+8]-w[i+5]*w[i+7])-w[i+1]*(w[i+3]*w[i+8]-w[i+5]*w[i+6])+w[i+2]*(w[i+3]*w[i+7]-w[i+4]*w[i+6]))/6;}return Math.abs(v);}
reg({id:'organic.create',group:'feature',summary:'有機ボディを作る（背骨に沿って超楕円の断面を積む）。shape:"slime" は丸いスライム状の塊（既定。両端が太く、丸く閉じて平らな面が出ない）、"tube" は両端が細い芋形の筒。端の形 capStart/capEnd は round（既定・丸く閉じる）| flat（平らな面）| open（布の口）。背骨は spine=[[x,y,z],...]（2点以上・なめらかにつなぐ）か、開いた線のスケッチ sketch。radius は最大の太さ（幅の半分 mm）、squash は 高さ÷幅（スライムのとき）',
  params:{spine:'[[x,y,z],...] 2点以上',sketch:'背骨にする開いた線のスケッチid（spine の代わり）',radius:'太さ（幅の半分 mm、既定20）',shape:'slime(既定)|tube',squash:'高さ÷幅（slime のとき。既定0.85、1=真ん丸）',keys:'[{u,a,b,n,tw}] を直接渡す（shape の代わり）',capStart:'round(既定)|flat|open',capEnd:'round(既定)|flat|open',capLen:'丸の長さ（端の太さ比。既定1）',flatBottom:'底を平らに置く深さ（mm。いちばん低い点からこの高さに水平な接地面ができる。Yが下）',flatBottomPct:'同じことを体の高さの%で（例 18）。flatBottom と両方なら mm が優先',keyCount:'キー数 2〜9（既定5）',out:'mesh(既定)|brep',segs:'背骨の分割(既定64)',ringPts:'断面の点数(既定48)',label:'履歴の名前'},
  example:{spine:[[0,0,0],[0,30,0]],radius:25,shape:'slime'},
  run(p){
    let spine=null,spineId=null;
    if(p.sketch!==undefined){spineId=skById(p.sketch).id;}
    else{spine=need(p,'spine');if(!Array.isArray(spine)||spine.length<2||!spine.every(q=>Array.isArray(q)&&q.length===3&&q.every(Number.isFinite)))throw new Error('spine は [[x,y,z],...] で2点以上（数だけ）');
      let L=0;for(let i=1;i<spine.length;i++)L+=Math.hypot(spine[i][0]-spine[i-1][0],spine[i][1]-spine[i-1][1],spine[i][2]-spine[i-1][2]);if(!(L>1e-6))throw new Error('背骨の長さが0');}
    const shape=p.shape===undefined?'slime':String(p.shape);if(shape!=='slime'&&shape!=='tube')throw new Error('shape は slime | tube');
    const r=p.radius===undefined?20:+p.radius;if(!(r>0))throw new Error('radius は 0 より大きい数（mm）');
    const cap=(v,d)=>{const x=v===undefined?d:String(v);if(!['round','flat','open'].includes(x))throw new Error('端の形は round | flat | open');return x;};
    const cs=cap(p.capStart,'round'),ce=cap(p.capEnd,'round');
    const out=p.out===undefined?'mesh':String(p.out);if(out!=='mesh'&&out!=='brep')throw new Error('out は mesh | brep');
    if(out==='brep'&&typeof OCCT==='undefined'||out==='brep'&&!OCCT)throw new Error('B-rep（OCCT）が読み込まれていない。project.new で kernel:occt にする');
    let keys;
    if(p.keys!==undefined){keys=p.keys;if(!Array.isArray(keys)||keys.length<2||!keys.every(k=>k&&Number.isFinite(+k.u)&&+k.a>0&&+k.b>0))throw new Error('keys は [{u:0〜1, a:幅の半分, b:高さの半分, n:張り}] を2つ以上（a・b は正の数）');
      keys=keys.map(k=>({u:+k.u,a:+k.a,b:+k.b,n:Number.isFinite(+k.n)?+k.n:2,tw:+k.tw||0}));}
    else keys=window.ckOrganicKeys(shape,r,p.keyCount,p.squash);
    const op={type:'organic',spineFix:true,keys,segs:Math.max(8,Math.min(160,Math.round(+p.segs||64))),ringPts:Math.max(12,Math.min(96,Math.round(+p.ringPts||48))),label:p.label};
    if(spine)op.spine=spine;else op.spineId=spineId;
    if(cs!=='flat')op.capStart=cs;if(ce!=='flat')op.capEnd=ce;
    if(p.flatBottom!==undefined){if(!(+p.flatBottom>=0))throw new Error('flatBottom は 0 以上の数（mm）');if(+p.flatBottom>0)op.flatBottom=+p.flatBottom;}
    if(p.flatBottomPct!==undefined){if(!(+p.flatBottomPct>=0&&+p.flatBottomPct<90))throw new Error('flatBottomPct は 0〜90（体の高さの%）');if(+p.flatBottomPct>0)op.flatBottomPct=+p.flatBottomPct;}
    if(p.capLen!==undefined){if(!(+p.capLen>0))throw new Error('capLen は 0 より大きい数');op.capLen=+p.capLen;}
    if(out==='brep'&&cs!=='open'&&ce!=='open'){op.out='brep';op.poleClose=true;}
    const n=bodies.length;if(!runOp(op))throw new Error('有機ボディを作れない（背骨が2点以上の線か確かめる）');
    const b=lastBody();let vol=null;try{vol=b.occtShape?massProps(b).volume:meshVolumeOf(b);}catch(_){}
    // 端に平らな面が残っていないかの目安: 背骨の端の向きに垂直（法線が±5.7°以内）な三角形の面積の合計。丸く閉じた端はほぼ0、平らな端は断面の面積
    let flat=null;if(spine){try{const d=(a,c)=>{const v=[c[0]-a[0],c[1]-a[1],c[2]-a[2]],l=Math.hypot(...v);return v.map(x=>x/l);};
      const d0=d(spine[0],spine[1]),d1=d(spine[spine.length-2],spine[spine.length-1]),mid=spine[0].map((x,k)=>(x+spine[spine.length-1][k])/2),ax=d(spine[0],spine[spine.length-1]);
      const w=cadWorldTris(b);flat={start:0,end:0};
      for(let i=0;i+8<w.length;i+=9){const e1=[w[i+3]-w[i],w[i+4]-w[i+1],w[i+5]-w[i+2]],e2=[w[i+6]-w[i],w[i+7]-w[i+1],w[i+8]-w[i+2]];
        const cx=[e1[1]*e2[2]-e1[2]*e2[1],e1[2]*e2[0]-e1[0]*e2[2],e1[0]*e2[1]-e1[1]*e2[0]],A=Math.hypot(...cx)/2;if(A<1e-12)continue;
        const nn=cx.map(x=>x/(2*A)),cen=[(w[i]+w[i+3]+w[i+6])/3,(w[i+1]+w[i+4]+w[i+7])/3,(w[i+2]+w[i+5]+w[i+8])/3];
        const side=(cen[0]-mid[0])*ax[0]+(cen[1]-mid[1])*ax[1]+(cen[2]-mid[2])*ax[2];
        if(side<0){if(Math.abs(nn[0]*d0[0]+nn[1]*d0[1]+nn[2]*d0[2])>.995)flat.start+=A;}else if(Math.abs(nn[0]*d1[0]+nn[1]*d1[1]+nn[2]*d1[2])>.995)flat.end+=A;}
      flat={start:round(flat.start,2),end:round(flat.end,2)};}catch(_){flat=null;}}
    // 接地面（下 -Y を向いた水平な面）の面積。底を平らにしていなければほぼ0
    let ground=null;try{const w=cadWorldTris(b);ground=0;for(let i=0;i+8<w.length;i+=9){const e1=[w[i+3]-w[i],w[i+4]-w[i+1],w[i+5]-w[i+2]],e2=[w[i+6]-w[i],w[i+7]-w[i+1],w[i+8]-w[i+2]];
      const cx=[e1[1]*e2[2]-e1[2]*e2[1],e1[2]*e2[0]-e1[0]*e2[2],e1[0]*e2[1]-e1[1]*e2[0]],A=Math.hypot(...cx)/2;if(A>1e-12&&cx[1]/(2*A)<-.9995)ground+=A;}ground=round(ground,1);}catch(_){ground=null;}
    return{body:b.name,bodies:bodies.length-n,shape,capStart:cs,capEnd:ce,out:b.occtShape?'brep':'mesh',volume_mm3:vol!==null?round(vol,1):null,flatEnd_mm2:flat,ground_mm2:ground,flatBottom:op.flatBottom||null,flatBottomPct:op.flatBottomPct||null,bbox:bboxOf(b)};}});
reg({id:'organic.merge',group:'feature',summary:'有機ボディを（なめらかボディの玉・管も一緒に）2つ以上、なめらかにつないで1つの体にする（スライムの合体）。extra で玉・管をその場で足せる。近づけた2つが首でつながって1つの塊になる。つなぎの丸み k が大きいほど首が太くつながる。元の有機ボディは履歴に残り、そのキーを直す（画面の取っ手・履歴の数値）と合体の形も変わる。布・袖・弧の板は対象外',
  params:{sources:'合体する体。履歴の番号か featureId の配列。有機ボディの操作でも、なめらかボディ（玉・管）の操作でもよい（省略＝有機ボディ全部）',withSdf:'true で、sources 省略のとき なめらかボディの体も入れる',colors:"元の体ごとの色 ['#ff7a7a','#7ac8ff']（#rrggbb・元の体の順）。省略＝元の体の色を引き継ぐ。首のあたりで色がなめらかに混ざる",brep:'true で B-rep の合体: 有機ボディをB-repにして（メッシュなら作り直す）、重なった体どうしを接合ブレンドでつなぐ。結果は B-rep の1つの体で、角R・面取り・STEP が効く。有機ボディだけ・体は少し重ねる・色は最初の体の1色',r:'brep のときの接合ブレンドの半径（mm）。省略＝一番細い体の太さの0.3倍',extra:"その場で足す形の配列。玉 {s:'ell',c:[x,y,z],r:[rx,ry,rz]} ・管 {s:'path',pts:[[x,y,z],...],r:数か点ごとの配列} ・円錐 {s:'cone',a,b,ra,rb} ・箱 {s:'box',c,h}",k:'つなぎの丸み（mm）。省略＝一番細い体の太さの0.7倍',cell:'升目（mm・小さいほど細かく重い）。省略＝全体の大きさの1/100',flatBottom:'合体した体の底を平らに置く深さ（mm）',flatBottomPct:'同じことを高さの%で',label:'履歴の名前'},
  example:{k:12},
  run(p){if(typeof window.ckOrganicMerge!=='function')throw new Error('合体の部品が読み込まれていない');
    if(p.k!==undefined&&!(+p.k>0))throw new Error('k は 0 より大きい数（mm）');if(p.cell!==undefined&&!(+p.cell>0))throw new Error('cell は 0 より大きい数（mm）');
    if(p.flatBottomPct!==undefined&&!(+p.flatBottomPct>=0&&+p.flatBottomPct<90))throw new Error('flatBottomPct は 0〜90');
    if(p.extra!==undefined&&!Array.isArray(p.extra))throw new Error('extra は形の配列');
    if(p.brep&&(p.extra||p.withSdf))throw new Error('brep は有機ボディだけ（extra・withSdf は使えない）');if(p.r!==undefined&&!(+p.r>0))throw new Error('r は 0 より大きい数（mm）');
    const r=window.ckOrganicMerge(p);if(r.error)throw new Error(r.error);
    const b=lastBody();let vol=null;try{vol=b.occtShape?massProps(b).volume:meshVolumeOf(b);}catch(_){}
    if(r.brep)return{body:b.name,brep:true,out:b.occtShape?'brep':'mesh',blends:r.blends,r:r.r,converted:r.converted,merged:r.merged,volume_mm3:vol!==null?round(vol,1):null,bbox:bboxOf(b),bodies:bodies.length};
    // 色の引き継ぎの確認: いちばん長い軸の両端（各5%）の頂点の色の平均
    let endColors=null;try{const g=b.mesh.geometry,ca=g.getAttribute('color'),pa=g.getAttribute('position');if(ca){const bb=bboxOf(b),ax=[0,1,2].sort((i,j)=>(bb.size[j]-bb.size[i]))[0],lo=bb.min[ax],sz=bb.size[ax],acc=[[0,0,0,0],[0,0,0,0]];
      for(let i=0;i<pa.count;i++){const t=(pa.getComponent(i,ax)-lo)/sz,e=t<.05?0:t>.95?1:-1;if(e<0)continue;acc[e][0]+=ca.getX(i);acc[e][1]+=ca.getY(i);acc[e][2]+=ca.getZ(i);acc[e][3]++;}
      endColors=acc.map(a=>a[3]?[round(a[0]/a[3]*255,0),round(a[1]/a[3]*255,0),round(a[2]/a[3]*255,0)]:null);}}catch(_){}
    // つながっているかの目安: 面の点を同じ位置どうしでつないだ時の塊の数（1ならひとつながり）
    let pieces=null;try{const w=cadWorldTris(b),key=(i)=>Math.round(w[i]*40)+','+Math.round(w[i+1]*40)+','+Math.round(w[i+2]*40),par=new Map();
      const f=(a)=>{let r2=a;while(par.get(r2)!==r2)r2=par.get(r2);let c=a;while(par.get(c)!==r2){const n2=par.get(c);par.set(c,r2);c=n2;}return r2;};
      for(let i=0;i+8<w.length;i+=9){const ks=[key(i),key(i+3),key(i+6)];for(const q of ks)if(!par.has(q))par.set(q,q);const r0=f(ks[0]);for(const q of ks.slice(1)){const rq=f(q);if(rq!==r0)par.set(rq,r0);}}
      const roots=new Set();for(const q of par.keys())roots.add(f(q));pieces=roots.size;}catch(_){pieces=null;}
    const rgb=h=>{const c=new THREE.Color(h);return[Math.round(c.r*255),Math.round(c.g*255),Math.round(c.b*255)];};
    return{body:b.name,merged:r.merged,extra:r.extra,removedSourceBodies:r.removed,sourceColors:(r.sourceColors||[]).map(c=>c?rgb(c):null),endColors,k:r.k,cell_mm:r.cell,pieces,volume_mm3:vol!==null?round(vol,1):null,bbox:bboxOf(b),bodies:bodies.length};}});
reg({id:'sdf.create',group:'feature',summary:'なめらかな玉・管・円錐・箱を、丸み k でつないで1つの体にする（スライムや芋虫の部品）。履歴に なめらかボディ の操作として残り、organic.merge で有機ボディと一緒に合体できる',
  params:{balls:'[{c:[x,y,z],r:数か[rx,ry,rz]}] 玉',tubes:'[{pts:[[x,y,z],...],r:数か点ごとの配列}] 管（点の列にそった管）',cones:'[{a,b,ra,rb}] 先細りの筒',boxes:'[{c,h:[hx,hy,hz],rr}] 角の丸い箱',k:'つなぎの丸み（mm・既定4）',cell:'升目（mm・既定は全体の1/100）',label:'履歴の名前'},
  example:{balls:[{c:[0,0,0],r:15}],tubes:[{pts:[[0,0,0],[40,0,0]],r:8}],k:6},
  run(p){const prims=[],k=p.k===undefined?4:+p.k;if(!(k>0))throw new Error('k は 0 より大きい数（mm）');
    const add=(s,P,key,txt)=>{const q={s,...P,k};if(typeof window.sdfPrimStrict!=='function')throw new Error('なめらかボディの部品が読み込まれていない');const bad=window.sdfPrimStrict(q);if(bad)throw new Error(txt+': '+bad);if(!window.sdfPrimFnPublic(q))throw new Error(txt+'を読めない');prims.push(q);};
    for(const b of p.balls||[])add('ell',{c:b.c,r:Array.isArray(b.r)?b.r:[b.r,b.r,b.r]},'balls','玉（c と r が要る）');
    for(const t of p.tubes||[])add('path',{pts:t.pts,r:t.r},'tubes','管（pts と r が要る）');
    for(const c of p.cones||[])add('cone',{a:c.a,b:c.b,ra:c.ra,rb:c.rb},'cones','円錐（a・b・ra・rb が要る）');
    for(const c of p.boxes||[])add('box',{c:c.c,h:c.h,rr:c.rr},'boxes','箱（c と h が要る）');
    if(!prims.length)throw new Error('balls・tubes・cones・boxes のどれかが1つ以上要る');
    const boxes=prims.map(P=>window.sdfPrimBoxPublic(P)),lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];for(const b of boxes)for(let i=0;i<3;i++){lo[i]=Math.min(lo[i],b[i]);hi[i]=Math.max(hi[i],b[i+3]);}
    const ext=Math.max(hi[0]-lo[0],hi[1]-lo[1],hi[2]-lo[2]),cell=p.cell!==undefined&&+p.cell>0?+p.cell:+Math.max(.4,Math.min(3,ext/100)).toFixed(2);
    const n=bodies.length;if(!runOp({type:'sdf',prims,cell,label:p.label||'なめらかボディ'})||bodies.length!==n+1)throw new Error('なめらかボディを作れない（升目 cell を大きくする）');
    const b=lastBody();let vol=null;try{vol=meshVolumeOf(b);}catch(_){}
    return{body:b.name,shapes:prims.length,k,cell_mm:cell,volume_mm3:vol!==null?round(vol,1):null,bbox:bboxOf(b)};}});
reg({id:'loft',group:'feature',summary:'2つ以上のスケッチ（閉じた図形が1つずつ）を滑らかにつないで体にする。sketches に順番に並べる。OCCT のときは3つ以上も可',
  params:{sketches:'[スケッチid, ...] 2つ以上。順番どおりにつなぐ',label:'履歴の名前',
    ruled:'bool（OCCTのみ・省略時false）断面の対応する点を直線で結ぶ。折れ線の断面の角を保つには exact:true と組み合わせる',
    exact:'bool（OCCTのみ・省略時false）輪郭を128点に取り直さず、そのまま使う。各断面を同じ頂点数・対応する始点・同じ回り順で描く',
    compat:'bool（OCCTのみ・省略時true、exact のときは false）false で断面どうしの点の対応を取り直さない',
    smooth:'bool（OCCTのみ・省略時true）false で断面の間の近似をなめらかにしない'},example:{sketches:['sketch-1','sketch-2']},
  run(p){const ids=need(p,'sketches');if(!Array.isArray(ids)||ids.length<2)throw new Error('sketches は2つ以上');
    const sections=ids.map(id=>({kind:'sketch',sketchId:skById(id).id}));
    const op={type:'loft',sections,label:p.label};
    if(p.exact===true)op.exact=true;
    if(p.ruled===true)op.ruled=true;
    if(typeof p.compat==='boolean')op.compat=p.compat;
    if(p.smooth===false)op.smooth=false;
    const n=bodies.length;if(!runOp(op))throw new Error('ロフトできない（各スケッチに閉じた図形が1つ必要。面の向き・位置も確かめる）');
    return{body:lastBody().name,bodies:bodies.length-n,bbox:bboxOf(lastBody())};}});
reg({id:'sweep',group:'feature',summary:'断面（閉じたスケッチ）をパス（開いた線のスケッチ）に沿って動かして体にする。断面はパスの始点から伸びる',
  params:{profile:'断面のスケッチid',path:'パスのスケッチid',smooth:'bool 滑らかな曲線にする',label:''},example:{profile:'sketch-1',path:'sketch-2'},
  run(p){const P=skById(need(p,'profile')),T=skById(need(p,'path'));const n=bodies.length;
    if(!runOp({type:'sweep',profileId:P.id,pathId:T.id,smooth:!!p.smooth,label:p.label}))throw new Error('スイープできない（断面は閉じた図形、パスは開いた線で、別のスケッチにする）');
    {const b=lastBody();let v=0;try{v=massProps(b).volume;}catch(_){}if(!(v>1e-6)){try{undo();}catch(_){}throw new Error('スイープの体積が0（断面がパスに垂直でない）。断面のスケッチの面を、パスの始点の向きに垂直にする');}}
    return{body:lastBody().name,bodies:bodies.length-n,bbox:bboxOf(lastBody())};}});
reg({id:'mirror',group:'transform',summary:'体を平面で鏡写しにする。plane: floor(XZ面)|front(XY面)|side(YZ面)|face(point と normal で任意の面)。union:true で元の体と合体、false で新しい体',
  params:{body:'体(または bodies)',plane:'floor|front|side|face',offset:'面のずれ mm',union:'bool',point:'[x,y,z] plane=face のとき',normal:'[x,y,z] plane=face のとき'},example:{body:0,plane:'side',offset:0,union:true},
  run(p){const list=bodyList(p);const plane=need(p,'plane');if(!['floor','front','side','face'].includes(plane))throw new Error('plane は floor/front/side/face');
    const op={type:'mirror',bodyIdxs:list.map(idxOf),plane,offset:num(p.offset,0),union:!!p.union};if(plane==='face'){op.planePoint=vec(need(p,'point')).toArray();op.planeNormal=vec(need(p,'normal')).toArray();}
    const n=bodies.length;if(!runOp(op))throw new Error('ミラーできない');return{union:op.union,newBodies:bodies.length-n};}});
reg({id:'pattern',group:'transform',summary:'体を並べて複製する。mode:linear は (dx,dy,dz) ずつずらして count 個（元を含む）、circular は axis(x|y|z) のまわりに pivot を中心に deg 度ずつ（full:true で360度を count 等分）',
  params:{body:'体(または bodies)',mode:'linear|circular',count:'個数(元を含む)',dx:'',dy:'',dz:'',axis:'x|y|z',deg:'度',full:'bool',pivot:'[x,y,z]'},example:{body:0,mode:'linear',count:4,dx:20},
  run(p){const list=bodyList(p);const mode=p.mode||'linear';if(!['linear','circular'].includes(mode))throw new Error('mode は linear/circular');const count=Math.floor(num(p.count,NaN));if(!(count>=2&&count<=500))throw new Error('count は 2〜500');
    const op={type:'pattern',bodyIdxs:list.map(idxOf),count,mode:mode==='circular'?'circ':'lin'};
    if(mode==='circular'){const ax=need(p,'axis');if(!['x','y','z'].includes(ax))throw new Error('axis は x/y/z');op.axis=ax;op.pivot=p.pivot||[0,0,0];op.full=!!p.full;op.deg=num(p.deg,0);if(!op.full&&!op.deg)throw new Error('deg か full:true が要る');}
    else{op.dx=num(p.dx,0);op.dy=num(p.dy,0);op.dz=num(p.dz,0);if(!(op.dx||op.dy||op.dz))throw new Error('dx/dy/dz のどれかが要る');}
    const n=bodies.length;if(!runOp(op))throw new Error('並べられない');return{added:bodies.length-n};}});
reg({id:'body.scale',group:'transform',summary:'体の寸法を変える。s=一様の倍率、または sx/sy/sz。pivot は拡大の中心（既定 原点）。一様でない倍率は円が楕円になる',
  params:{body:'体',s:'一様の倍率',sx:'',sy:'',sz:'',pivot:'[x,y,z]'},example:{body:0,s:1.5},
  run(p){const b=bodyOf(p.body);const u=p.s!==undefined?num(p.s,NaN):null;const sx=u??num(p.sx,1),sy=u??num(p.sy,1),sz=u??num(p.sz,1);
    if(![sx,sy,sz].every(v=>v>1e-3))throw new Error('倍率は0.001より大きい数');if(sx===1&&sy===1&&sz===1)throw new Error('倍率が全部1');
    if(!runOp({type:'scale',bodyIdxs:[idxOf(b)],sx,sy,sz,pivot:p.pivot||[0,0,0]}))throw new Error('尺度を変えられない');return{scale:[sx,sy,sz],bbox:bboxOf(b)};}});
reg({id:'body.duplicate',group:'transform',summary:'体を複製する（dx,dy,dz ずらす）',params:{body:'体',dx:'',dy:'',dz:''},example:{body:0,dx:30},
  run(p){const b=bodyOf(p.body);const n=bodies.length;if(!runOp({type:'duplicate',bodyIdxs:[idxOf(b)],dx:num(p.dx,0),dy:num(p.dy,0),dz:num(p.dz,0)}))throw new Error('複製できない');return{newBody:lastBody().name,added:bodies.length-n};}});
reg({id:'slice',group:'feature',summary:'体を標準の平面で2つに切り分ける（見た目の断面でなく形が分かれる）。plane: floor(XZ, offsetはY位置)|front(XY, offsetはZ位置)|side(YZ, offsetはX位置)',
  params:{body:'体(または bodies。省略=全部)',plane:'floor|front|side',offset:'位置 mm'},example:{plane:'floor',offset:10},
  run(p){const plane=need(p,'plane');if(!['floor','front','side'].includes(plane))throw new Error('plane は floor/front/side');const list=(p.body!==undefined||p.bodies!==undefined)?bodyList(p):bodies.slice();
    const n=bodies.length;if(!runOp({type:'slice',plane,offset:num(p.offset,0),bodyIdxs:list.map(idxOf)}))throw new Error('切れない（平面が体に当たっていない？）');return{added:bodies.length-n};}});
reg({id:'face.offset',group:'feature',summary:'面を点で指して、面に垂直に dist mm 動かす（平面は押し出す/削る。dist>0 で外へ）。face.pull と違い、曲面も動かせる',
  params:{point:'[x,y,z]',dist:'mm',body:'体'},example:{point:[0,0,12],dist:2},
  run(p){const f=pickFace(need(p,'point'),p.body,p.tol);const d=num(p.dist,NaN);if(!Number.isFinite(d)||Math.abs(d)<0.05)throw new Error('dist は 0.05 以上の絶対値');
    const sig={kind:'occtFace',bodyIdx:idxOf(f.b),faceIndex:f.b.occtFaces.indexOf(f.f),p:f.f.center.toArray(),n:f.f.normal.toArray()};
    if(!runOp({type:'faceoffset',faces:[sig],dist:d}))throw new Error('面を動かせなかった（距離を小さくする）');return{dist:d};}});
reg({id:'body.blend',group:'feature',summary:'重なった2つの体の接合部を丸める（接合ブレンド）。2つの体を少し交差させておく。r は半径',
  params:{bodies:'[体, 体]',r:'半径 mm'},example:{bodies:[0,1],r:3},
  run(p){const list=need(p,'bodies').map(bodyOf);if(list.length!==2)throw new Error('bodies は2つ');const r=num(p.r,NaN);if(!(r>=0.1))throw new Error('r は 0.1 以上');
    if(!runOp({type:'bodyop',op:'blend',bodyIdxs:list.map(idxOf),r}))throw new Error(typeof lastBlendError==='string'&&lastBlendError?lastBlendError:'接合ブレンドできない');return{r};}});
reg({id:'measure.distance',group:'inspect',readonly:true,summary:'2点の距離と差（dx,dy,dz）。画面の「計測」と同じ',params:{a:'[x,y,z]',b:'[x,y,z]'},example:{a:[0,0,0],b:[30,40,0]},
  run(p){const A=vec(need(p,'a')),B=vec(need(p,'b'));const d=B.clone().sub(A);return{distance_mm:round(d.length(),4),dx:round(d.x,4),dy:round(d.y,4),dz:round(d.z,4)};}});
// ---- メッシュの入出力（3MF・STL/OBJ 読み込み・URDF）。計算の核は meshio-core.js（CK_MESHIO）
const MIO=()=>{if(!window.CK_MESHIO)throw new Error('CK_MESHIO が無い');return window.CK_MESHIO;};
const yUpToZup=(p)=>[p[0],-p[2],p[1]],zUpToYup=(p)=>[p[0],p[2],-p[1]];
function trisToB64(tris,mapFn){const f=new Float32Array(tris.length*9);let k=0;for(const t of tris)for(const v of t){const q=mapFn?mapFn(v):v;f[k++]=q[0];f[k++]=q[1];f[k++]=q[2];}return MIO().b64encode(new Uint8Array(f.buffer));}
function bodyTrisZup(b){return bodyStlTris(b);} // ポーズを焼き込んだ Z上・mm
function withDesignPose(fn){ // 関節の値を全部0（設計姿勢）にして fn を呼び、元に戻す
  const sv=assemblyJoints.map(j=>[j,j.value,j.value2,j.value3]);
  try{for(const j of assemblyJoints){j.value=0;if(j.value2!==undefined)j.value2=0;if(j.value3!==undefined)j.value3=0;}applyAssemblyToBodies();return fn();}
  finally{for(const [j,a,b2,c2] of sv){j.value=a;if(j.value2!==undefined)j.value2=b2;if(j.value3!==undefined)j.value3=c2;}applyAssemblyToBodies();}}
function export3mf(p){
  const objs=bodies.map(b=>({name:b.name||('body '+b.colorIdx),tris:bodyTrisZup(b)})).filter(o=>o.tris.length);
  if(!objs.length)throw new Error('3MFにできる体が無い');
  const u8=MIO().write3mf(objs,{title:String(p.title||'CadKit')});
  return{format:'3mf',bytes:u8.length,objects:objs.length,triangles:objs.reduce((a,o)=>a+o.tris.length,0),base64:MIO().b64encode(u8),note:'単位 mm・Z上。bodies の姿勢を焼き込んで書く'};}
function urdfSafeName(s,used){let n=String(s||'link').replace(/[^A-Za-z0-9_\-]+/g,'_').replace(/^_+|_+$/g,'')||'link';if(/^[0-9]/.test(n))n='l_'+n;let k=n,i=2;while(used.has(k))k=n+'_'+(i++);used.add(k);return k;}
function exportUrdf(p){
  if(!bodies.length)throw new Error('体が無い');
  const M=MIO(),warnings=[],density=num(p.density,1)*1000,K=0.001; // density は g/cm3 → kg/m3
  return withDesignPose(()=>{
    const used=new Set(),linkOfComp=new Map(),links=[];
    const bodiesOf=(c)=>c.idxs.map(i=>bodies.find(b=>b.colorIdx===i)).filter(Boolean);
    const inComp=new Set();for(const c of components)for(const i of c.idxs)inComp.add(i);
    const orphans=bodies.filter(b=>!inComp.has(b.colorIdx));
    const mk=(name,bs)=>({name:urdfSafeName(name,used),bodies:bs,origin:[0,0,0]});
    // 根の link: 成分に入っていない体（あれば）
    let baseLink=null;if(orphans.length||!components.length){baseLink=mk(components.length?'base_link':(p.name||'base_link'),orphans.length?orphans:bodies.slice());links.push(baseLink);}
    for(const c of components){const L=mk(c.name,bodiesOf(c));L.comp=c;linkOfComp.set(c.id,L);links.push(L);}
    const joints=[],childLinks=new Set();
    const jointLink=(j)=>linkOfComp.get(j.childId);
    // 関節の位置 → 子 link の原点（ワールド軸に平行な座標系。単位 m・Z上）
    for(const j of assemblyJoints){const cl=jointLink(j);if(cl&&!cl.origin2){cl.origin=yUpToZup(j.p).map(v=>v*K);cl.origin2=true;}}
    const urdfJoints=[];
    for(const j of assemblyJoints){
      const cl=linkOfComp.get(j.childId),pl=linkOfComp.get(j.parentId)||baseLink;if(!cl||!pl)continue;
      const d=yUpToZup(j.d),dl=Math.hypot(...d)||1,ax=d.map(v=>+(v/dl).toFixed(9));
      let type=j.type,limit=null;
      if(type==='revolute'){limit={lower:j.min*Math.PI/180,upper:j.max*Math.PI/180,effort:100,velocity:3.14159};if(j.max-j.min>=359.999){type='continuous';limit=null;}}
      else if(type==='prismatic')limit={lower:j.min*K,upper:j.max*K,effort:100,velocity:1};
      else if(type==='fixed'){}
      else{warnings.push('関節「'+j.name+'」('+j.type+') は URDF に無い種類なので fixed にした');type='fixed';}
      urdfJoints.push({name:urdfSafeName(j.name||j.id,new Set(urdfJoints.map(x=>x.name))),type,parent:pl.name,child:cl.name,origin:{xyz:cl.origin.map((v,i)=>v-pl.origin[i]),rpy:[0,0,0]},axis:(type==='fixed')?null:ax,limit});
      childLinks.add(cl.name);
    }
    // 親の関節が無い成分は、根の link に fixed でつなぐ
    const root=baseLink||links[0];
    for(const L of links){if(L===root||childLinks.has(L.name))continue;urdfJoints.push({name:urdfSafeName(root.name+'_to_'+L.name,new Set(urdfJoints.map(x=>x.name))),type:'fixed',parent:root.name,child:L.name,origin:{xyz:L.origin.map((v,i)=>v-root.origin[i]),rpy:[0,0,0]},axis:null,limit:null});
      if(assemblyJoints.length)warnings.push('成分「'+(L.comp?L.comp.name:L.name)+'」には親の関節が無いので、根に固定した');}
    if(assemblyLoops.length)warnings.push('閉ループ '+assemblyLoops.length+' 本は URDF に書けないので無視した（開いた木だけ）');
    const meshes={},robotLinks=[];
    for(const L of links){
      const tris=[];for(const b of L.bodies)tris.push(...bodyTrisZup(b));
      let mass,com=[0,0,0],inertia=null,vis=null;
      if(tris.length){
        const file='meshes/'+L.name+'.stl';meshes[file]=M.b64encode(M.writeStlBinary(tris));
        vis={mesh:file,scale:[K,K,K]};
        const bb=M.meshBBox(tris),vol=Math.abs(L.bodies.reduce((a,b)=>a+M.meshVolume(bodyTrisZup(b)),0))*1e-9;mass=Math.max(vol*density,1e-6);
        const c=[0,1,2].map(i=>(bb.min[i]+bb.max[i])/2*K-L.origin[i]),w=[0,1,2].map(i=>(bb.max[i]-bb.min[i])*K);
        com=c;inertia={ixx:mass/12*(w[1]**2+w[2]**2),ixy:0,ixz:0,iyy:mass/12*(w[0]**2+w[2]**2),iyz:0,izz:mass/12*(w[0]**2+w[1]**2)};
      }
      const col=L.bodies[0]&&L.bodies[0].mesh.material&&L.bodies[0].mesh.material.color;
      robotLinks.push({name:L.name,visual:vis,visualOrigin:{xyz:L.origin.map(v=>-v),rpy:[0,0,0]},mass,com,inertia,color:col?[+col.r.toFixed(3),+col.g.toFixed(3),+col.b.toFixed(3),1]:null});
    }
    if(robotLinks.some(l=>l.mass!==undefined))warnings.push('慣性は外接箱の一様な密度（'+(density/1000)+' g/cm3）で近似した');
    const name=String(p.name||'cadkit_robot').replace(/[^A-Za-z0-9_\-]+/g,'_')||'cadkit_robot';
    const urdf=M.writeUrdf({name,links:robotLinks,joints:urdfJoints});
    const files=[{name:name+'.urdf',data:M.utf8encode(urdf)}];for(const f of Object.keys(meshes))files.push({name:f,data:M.b64decode(meshes[f])});
    return{format:'urdf',name,links:robotLinks.length,joints:urdfJoints.length,urdf,meshes,zip:M.b64encode(M.zipWrite(files)),warnings,note:'位置は m・Z上、mesh は mm の STL（scale 0.001）。zip は .urdf と meshes/ を入れたもの'};
  });}
function exportObj(p){
  const zup=p.zup===true,objs=bodies.map(b=>{const t=bodyTrisZup(b);return{name:b.name||('body '+b.colorIdx),tris:zup?t:t.map(tr=>tr.map(zUpToYup))};}).filter(o=>o.tris.length);
  if(!objs.length)throw new Error('OBJにできる体が無い');
  const text=MIO().writeObj(objs,{title:String(p.title||'CadKit'),unit:'mm'});
  return{format:'obj',bytes:text.length,objects:objs.length,triangles:objs.reduce((a,o)=>a+o.tris.length,0),text,note:'単位 mm・'+(zup?'Z上':'Y上（CadKit の向きのまま）')+'。体ごとに o を切る。色・材質（mtl）は書かない'};}
function exportIges(){
  if(!OCCT)throw new Error('IGES は B-rep（OCCT）の体だけ書き出せる');
  if(bodies.some(b=>!b.occtShape))throw new Error('IGES は B-rep の体だけ書き出せる（メッシュの体が混ざっている）');
  const w=new OCCT.IGESControl_Writer_1(),pr=new OCCT.Message_ProgressRange_1(),zUp=new THREE.Matrix4().makeRotationX(Math.PI/2),copies=[];let added=0;
  try{
    for(const b of bodies){b.mesh.updateMatrixWorld();const shape=occtTransformShape(b.occtShape,zUp.clone().multiply(b.mesh.matrixWorld));copies.push(shape);if(w.AddShape(shape,pr))added++;}
    if(!added)throw new Error('IGES に書ける形が無かった');
    w.ComputeModel();try{OCCT.FS.unlink('/cadkit.igs');}catch(_){}
    if(!w.Write_2('/cadkit.igs',false))throw new Error('IGES を書けなかった');
    const text=new TextDecoder('latin1').decode(OCCT.FS.readFile('/cadkit.igs'));
    return{format:'iges',bytes:text.length,bodies:added,text,note:'単位 mm・Z上（STEP と同じ向き）。B-rep の体だけ'};
  }finally{for(const s of copies)try{s.delete();}catch(_){}}}
reg({id:'file.export',group:'project',readonly:true,summary:'いまの体を STEP（B-repだけ・mm実寸・Z上）、IGES（B-repだけ・mm・Z上）、STL（ASCII）、OBJ（mm・体ごとに o。既定は Y上）、3MF（mm・Z上。base64 の ZIP）、URDF（links は成分、joints は関節。mesh は STL。zip も返す）にして返す。ファイルに書くのは呼ぶ側（kits-mcp の cadkit_export）',
  params:{format:'step|iges|stl|obj|3mf|urdf|svg-color|png-alpha（色つきSVG・透過PNG。view/style/margin 等は export.svg_color と同じ）',zup:'obj: true で Z上（既定は CadKit と同じ Y上）',name:'urdf: ロボットの名前',density:'urdf: 質量の計算に使う密度 g/cm3(既定 1)',title:'3mf: タイトル'},example:{format:'3mf'},
  run(p){const f=String(p.format||'step').toLowerCase();if(!bodies.length)throw new Error('体が無い');
    if(f==='svg-color'||f==='svg_color'){const r=ck3dBuild(p);if(r.fallback){const q=ck3dPng(p);return{format:'svg-color',fallback:'png',png:q.png,w:q.w,h:q.h};}const svg=ck3dSvg(r,p);return{format:'svg-color',bytes:svg.length,text:svg,svg,w:+r.W.toFixed(1),h:+r.H.toFixed(1),shapes:r.shapes};}
    if(f==='png-alpha'||f==='png_alpha'){const q=ck3dPng(p);return{format:'png-alpha',png:q.png,w:q.w,h:q.h};}
    if(f==='step'){const t=window.__exportStepString&&window.__exportStepString();if(!t)throw new Error('STEPは B-rep の体だけ書き出せる（メッシュの体が混ざっている？）');return{format:'step',bytes:t.length,text:t};}
    if(f==='stl'){const t=window.__exportStlString&&window.__exportStlString();if(!t)throw new Error('STLにできない');return{format:'stl',bytes:t.length,text:t};}
    if(f==='iges')return exportIges();
    if(f==='obj')return exportObj(p);
    if(f==='3mf')return export3mf(p);
    if(f==='urdf')return exportUrdf(p);
    throw new Error('format は step/iges/stl/obj/3mf/urdf');}});
function addMeshBody(trisZup,label,zup){ // 三角形（mm）を1つの体として足す（Z上なら Y上に直す）
  if(!trisZup.length)throw new Error('三角形が無い');
  const pos=trisToB64(trisZup,zup===false?null:zUpToYup);
  if(!runOp({type:'importmesh',pos,label:String(label||'メッシュ').slice(0,80)}))throw new Error('メッシュを読み込めない');
  return lastBody();}
const b64OrText=(p)=>{if(typeof p.base64==='string')return MIO().b64decode(p.base64);if(typeof p.text==='string')return MIO().utf8encode(p.text);throw new Error('base64（バイナリ）か text（ASCII）で中身を渡す');};
reg({id:'file.import_iges',group:'project',summary:'IGES の文字列を読み込んで1つの体にする（B-rep。履歴に入る）。Z上の想定（zup:false で Y上）。曲面・ソリッドは読めるが、IGES が線や点だけのときは断る',
  params:{text:'IGESファイルの中身の文字列',base64:'text の代わりに base64',label:'体の名前',zup:'bool(既定 true)'},example:{text:'... S0000001 ...'},
  run(p){const u8=b64OrText(p),data=MIO().utf8decode(u8);if(!data.split(/\r?\n/).some(l=>l.length>=73&&l[72]==='S'))throw new Error('data は IGES ファイルの文字列（80桁の行・S/G/D/P/T の区分）');
    const n=bodies.length;if(!runOp({type:'importiges',data,label:p.label||'IGES',zup:p.zup!==false}))throw new Error('IGES を読み込めない（B-rep の面が無い・壊れている？）');return{body:lastBody().name,added:bodies.length-n,bbox:bboxOf(lastBody())};}});
reg({id:'file.import_3mf',group:'project',summary:'3MF（base64 の ZIP）を読み込む。build の item ごとに1つの体（メッシュ）にする。単位は mm に直す。Z上の想定（zup:false で Y上）',
  params:{base64:'3MFファイルの中身を base64 にした文字列',label:'体の名前の頭（省略=3MF内の名前）',zup:'bool(既定 true)'},example:{base64:'UEsDBBQ...'},
  run(p){const r=MIO().read3mf(b64OrText(p));if(!r.objects.length)throw new Error('3MF に形が無い');const n=bodies.length,out=[];
    r.objects.forEach((o,i)=>{const b=addMeshBody(o.tris,(p.label?p.label+(r.objects.length>1?' '+(i+1):''):(o.name||'3MF '+(i+1))),p.zup);out.push({name:b.name,triangles:o.tris.length,volume_mm3:round(Math.abs(MIO().meshVolume(o.tris)),1)});});
    return{added:bodies.length-n,objects:out,unit:r.unit,warnings:r.warnings};}});
reg({id:'file.import_mesh',group:'project',summary:'STL（ASCII/バイナリ）か OBJ を読み込んで1つの体（メッシュ）にする。形式は format か名前の拡張子（省略=STL か OBJ か自動）。mm・Z上の想定（zup:false で Y上、scale で倍率）',
  params:{base64:'ファイルの中身を base64 にした文字列',text:'ASCII の STL/OBJ の文字列',format:'stl|obj(省略=自動)',label:'体の名前',scale:'倍率(既定 1)',zup:'bool(既定 true)'},example:{text:'solid x ...',format:'stl'},
  run(p){const u8=b64OrText(p);let f=String(p.format||'').toLowerCase();if(!f){const head=MIO().utf8decode(u8.subarray(0,Math.min(u8.length,2000)));f=/^\s*(#|v\s|o\s|g\s|mtllib)/m.test(head)&&!/^\s*solid\b/.test(head)?'obj':'stl';}
    let tris=f==='obj'?MIO().parseObj(MIO().utf8decode(u8)):MIO().parseStl(u8);const sc=num(p.scale,1);if(sc!==1)tris=tris.map(t=>t.map(v=>[v[0]*sc,v[1]*sc,v[2]*sc]));
    const b=addMeshBody(tris,p.label||('メッシュ '+f.toUpperCase()),p.zup);return{body:b.name,triangles:tris.length,volume_mm3:round(Math.abs(MIO().meshVolume(tris)),1),format:f};}});
reg({id:'file.import_urdf',group:'project',summary:'URDF を読み込む。link は成分（component）、visual は体（メッシュ）、joint は関節にする。mesh は files（{パス: base64}）か zip（base64 の ZIP）で渡す。STL/OBJ に対応（box/cylinder/sphere は自分で作る）。単位は m→mm、Z上→Y上。revolute/continuous→回転、prismatic→直動、fixed→固定',
  params:{urdf:'URDF の文字列（zip に入っていれば省略可）',files:'{ "meshes/a.stl": base64, ... }',zip:'.urdf と meshes を入れた ZIP の base64',scale:'長さの倍率（既定 1000=m→mm）'},example:{urdf:'<robot name="r">...</robot>'},
  run(p){const M=MIO(),files={},warnings=[];let text=typeof p.urdf==='string'?p.urdf:null;
    if(p.zip){for(const e of M.zipRead(M.b64decode(p.zip))){files[e.name]=e.data;if(!text&&/\.urdf$/i.test(e.name))text=M.utf8decode(e.data);}}
    if(p.files)for(const [k,v] of Object.entries(p.files))files[k]=M.b64decode(v);
    if(!text)throw new Error('urdf（文字列）か、.urdf を含む zip を渡す');
    const robot=M.parseUrdf(text);warnings.push(...(robot.warnings||[]));
    const W=M.urdfWorldTransforms(robot),frames=M.urdfJointFrames(robot),K=num(p.scale,1000);
    const toCad=(v)=>{const q=zUpToYup([v[0]*K,v[1]*K,v[2]*K]);return q;};
    const findFile=(fn)=>{const norm=String(fn).replace(/^package:\/\/[^\/]+\//,'').replace(/^file:\/\//,'').replace(/^\.\//,'');
      if(files[norm])return files[norm];const base=norm.split('/').pop();const k=Object.keys(files).find(x=>x===norm||x.endsWith('/'+norm)||x.split('/').pop()===base);return k?files[k]:null;};
    const compOfLink=new Map(),made=[];const n0=bodies.length;
    for(const L of robot.links){
      const idxs=[];let vi=0;
      for(const v of L.visuals){
        let tris=null;const g=v.geometry;
        try{
          if(g.type==='mesh'){const d=findFile(g.filename);if(!d){warnings.push('mesh「'+g.filename+'」が files / zip に無い（link '+L.name+'）');continue;}
            tris=/\.obj$/i.test(g.filename)?M.parseObj(M.utf8decode(d)):/\.stl$/i.test(g.filename)?M.parseStl(d):null;if(!tris){warnings.push('「'+g.filename+'」は STL か OBJ だけ読める');continue;}
            const sc=g.scale||[1,1,1];tris=tris.map(t=>t.map(q=>[q[0]*sc[0],q[1]*sc[1],q[2]*sc[2]]));}
          else tris=M.primitiveMesh(g);
        }catch(e){warnings.push('link '+L.name+' の形を作れない: '+e.message);continue;}
        const T=M.mat4Mul(W[L.name],M.mat4FromRpyXyz(v.origin.rpy,v.origin.xyz));
        const wt=tris.map(t=>t.map(q=>M.mat4Apply(T,q))); // URDF のワールド（m・Z上）
        const pos=trisToB64(wt,(q)=>toCad(q));
        if(!runOp({type:'importmesh',pos,label:L.name+(L.visuals.length>1?' '+(++vi):'')})){warnings.push('link '+L.name+' の形を読み込めない');continue;}
        idxs.push(lastBody().colorIdx);
        if(v.color){const b=lastBody();try{b.mesh.material.color.setRGB(v.color[0],v.color[1],v.color[2]);}catch(_){}}
      }
      const c={id:stableId('component'),name:String(L.name).slice(0,120),parentId:null,idxs,visible:true,locked:false,frame:null};components.push(c);compOfLink.set(L.name,c);made.push(c.name);
    }
    let nj=0;
    const typeMap={revolute:'revolute',continuous:'revolute',prismatic:'prismatic',fixed:'fixed',planar:'planar'};
    for(const jf of frames){
      const J=robot.joints.find(x=>x.name===jf.name),par=compOfLink.get(J.parent),ch=compOfLink.get(J.child);if(!par||!ch)continue;
      let type=typeMap[J.type];if(!type){warnings.push('関節「'+J.name+'」('+J.type+') は fixed にした');type='fixed';}
      let min=-180,max=180;
      if(J.type==='revolute'&&jf.lower!==null&&jf.upper!==null){min=jf.lower*180/Math.PI;max=jf.upper*180/Math.PI;}
      else if(J.type==='prismatic'){min=(jf.lower!==null?jf.lower:-0.1)*K;max=(jf.upper!==null?jf.upper:0.1)*K;}
      else if(type==='planar'){min=-100;max=100;}
      if(min>max)[min,max]=[max,min];
      const d=jf.d?zUpToYup(jf.d):[0,1,0],dl=Math.hypot(...d)||1;
      const pj={id:stableId('joint'),name:String(J.name).slice(0,120),parentId:par.id,childId:ch.id,type,p:toCad(jf.p).map(v=>+v.toFixed(6)),d:d.map(v=>+(v/dl).toFixed(9)),min:+min.toFixed(6),max:+max.toFixed(6),value:0};
      if(type==='planar'){pj.value2=0;pj.value3=0;}
      if(componentWouldCycle(ch.id,par.id)||assemblyJoints.some(x=>x.childId===ch.id)){warnings.push('関節「'+J.name+'」は木にならないので飛ばした');continue;}
      assemblyJoints.push(pj);ch.parentId=par.id;nj++;}
    applyAssemblyToBodies();
    return{robot:robot.name,links:made,joints:nj,bodies:bodies.length-n0,warnings};}});
reg({id:'file.import_step',group:'project',summary:'STEP の文字列を読み込んで1つの体にする（履歴に入る）。Z上のSTEP想定（zup:false で Y上）。IGES は file.import_iges、STL/OBJ は file.import_mesh、3MF は file.import_3mf、URDF は file.import_urdf',
  params:{data:'STEPファイルの中身の文字列',label:'体の名前',zup:'bool(既定 true)'},example:{data:'ISO-10303-21;...'},
  run(p){const data=need(p,'data');if(typeof data!=='string'||!data.includes('ISO-10303'))throw new Error('data は STEP ファイルの文字列');const n=bodies.length;
    if(!runOp({type:'importstep',data,label:p.label||'STEP',zup:p.zup!==false}))throw new Error('STEPを読み込めない');return{body:lastBody().name,added:bodies.length-n,bbox:bboxOf(lastBody())};}});
// ---- スケッチのトリム・延長（画面の「トリム」「延長」と同じ計算 = CK_SKOP）
function skopOpts(){return{rectCorners,outline:shapeOutlineUV};}
reg({id:'sketch.trim',group:'sketch',summary:'スケッチの線を、ほかの線との交点までで切り落とす。at=[u,v] に近い線（折れ線・矩形の辺・円・円弧）のその部分が消える。円は円弧になり、円弧は短くなる（真ん中を切ると円弧が2つ）。拘束・パラメータの結びが付いたスケッチは断る',
  params:{sketch:'スケッチid(省略=最後)',at:'[u,v] 切り落とす部分の上の点（スケッチ面の座標）',R:'点から線までの許容mm(既定2.5)'},example:{at:[55,0]},
  run(p){const sk=skOf(p);const at=need(p,'at');if(!Array.isArray(at)||at.length!==2)throw new Error('at は [u,v]');if(!window.CK_SKOP)throw new Error('CK_SKOP が無い');
    const r=window.CK_SKOP.trimAt(sk,at.map(Number),Object.assign(skopOpts(),p.R?{R:+p.R}:{}));if(r.error)throw new Error(r.error);
    sk.shapes=r.shapes;rebuildSketchLines(sk);replayOps();return{shapes:sk.shapes.length,kind:r.kind,pieces:r.pieces,message:r.message,removed:r.removed};}});
reg({id:'sketch.extend',group:'sketch',summary:'開いた折れ線の端を、いまの向きに伸ばして最初に当たる線（ほかの図形・自分の別の辺・円）まで届かせる。円弧の端は円周に沿って、最初に当たる線・円・円弧まで伸ばす。at=[u,v] は伸ばしたい端の近くの点',
  params:{sketch:'スケッチid(省略=最後)',at:'[u,v] 端の近く',R:'端までの許容mm(既定8)'},example:{at:[30,0]},
  run(p){const sk=skOf(p);const at=need(p,'at');if(!Array.isArray(at)||at.length!==2)throw new Error('at は [u,v]');if(!window.CK_SKOP)throw new Error('CK_SKOP が無い');
    const r=window.CK_SKOP.extendAt(sk,at.map(Number),Object.assign(skopOpts(),p.R?{R:+p.R}:{}));if(r.error)throw new Error(r.error);
    sk.shapes=r.shapes;rebuildSketchLines(sk);replayOps();return{shape:r.shape,end:r.end,from:r.from,to:r.to,length_mm:r.length,message:r.message};}});
// ---- 穴・ねじ・抜き勾配・リブ（2026-12-16）------------------------------------------------------------
// 穴 = 道具（円を押し出した体）を作って、対象の体からだけ引き算する。他の体は削らない。操作は履歴に入り、保存・再生できる。
//   引き算の op に hole:{...} を付ける: 穴の一覧（inspect.holes）と図面（中心線・Ø・M6 の表示）がここから読む。
// ねじ = ねじ穴（呼びの下穴径で穴を開け、M6x1.0 を記録して図面に出す）。ねじ山の螺旋は作らない（印刷・加工は下穴＋呼びで足りる）。
const THREADS={M2:[0.4,1.6],'M2.5':[0.45,2.05],M3:[0.5,2.5],M4:[0.7,3.3],M5:[0.8,4.2],M6:[1,5],M8:[1.25,6.8],M10:[1.5,8.5],M12:[1.75,10.2],M14:[2,12],M16:[2,14],M20:[2.5,17.5]};
function parseThread(spec){
  let name,pitch;
  if(spec&&typeof spec==='object'){name=String(spec.size||spec.name||'');pitch=spec.pitch;}else name=String(spec);
  const m=/^M(\d+(?:\.\d+)?)(?:x(\d+(?:\.\d+)?))?$/i.exec(name.trim());if(!m)throw new Error('ねじは M6 や M6x0.75 の形で（thread.table に一覧）');
  const key='M'+m[1],major=+m[1];let pit=m[2]!==undefined?+m[2]:(pitch!==undefined?+pitch:null);const std=THREADS[key];
  if(pit===null){if(!std)throw new Error('M'+m[1]+' は表に無い。M6x1.0 のようにピッチも書く');pit=std[0];}
  const tap=(std&&Math.abs(pit-std[0])<1e-9)?std[1]:round(major-pit,3);
  if(!(pit>0&&major>pit))throw new Error('ねじの呼びとピッチがおかしい');
  return{name:'M'+m[1]+'x'+pit,major,pitch:pit,tapDrill:tap};
}
reg({id:'thread.table',group:'feature',readonly:true,summary:'メートルねじ（並目）の表: 呼び・ピッチ・下穴径。hole の thread に M6 と書くと、この下穴径で穴を開ける',params:{},example:{},
  run(){return{threads:Object.entries(THREADS).map(([k,v])=>({size:k,pitch:v[0],tapDrill_mm:v[1]})),note:'細目は M8x1.0 のようにピッチを書く（下穴径=呼び−ピッチ）'};}});
function holeFrame(origin,n){const ref=Math.abs(n.z)>0.9?new THREE.Vector3(1,0,0):new THREE.Vector3(0,0,1);const u=ref.clone().addScaledVector(n,-ref.dot(n)).normalize();return{origin:origin.toArray(),n:n.toArray(),u:u.toArray()};}
function frameSketch(origin,n,shapes,name){const sk=addSketchData('floor',0,shapes);sk.frame=holeFrame(origin,n);registerSketchFrame(sk);sk.name=name;return sk;}
function bboxCorners(b){const bb=new THREE.Box3().setFromObject(b.mesh);const out=[];for(const x of[bb.min.x,bb.max.x])for(const y of[bb.min.y,bb.max.y])for(const z of[bb.min.z,bb.max.z])out.push(new THREE.Vector3(x,y,z));return{bb,corners:out};}
// ---- 円筒の側面の上の点（穴・ボスを半径方向に立てる）。平らな面の点は今までどおり pickFace（2026-12-18 第8波）
function ckCylOfFace(f){if(!f||f.planar||!f.face)return null;const ad=new OCCT.BRepAdaptor_Surface_2(f.face,true);
  try{if(ad.GetType().value!==OCCT.GeomAbs_SurfaceType.GeomAbs_Cylinder.value)return null;const cy=ad.Cylinder(),loc=cy.Location(),ax=cy.Axis().Direction(),r=cy.Radius();
    const out={p:new THREE.Vector3(loc.X(),loc.Y(),loc.Z()),axis:new THREE.Vector3(ax.X(),ax.Y(),ax.Z()).normalize(),r,rev:f.face.Orientation_1()===OCCT.TopAbs_Orientation.TopAbs_REVERSED};ax.delete();loc.delete();cy.delete();return out;}finally{ad.delete();}}
function ckCylSite(pt,bodySel){const P=vec(pt),cand=bodySel!==undefined?[bodyOf(bodySel)]:bodies;let best=null;
  for(const b of cand)for(const f of (b.occtFaces||[])){if(f.planar)continue;let c=null;try{c=ckCylOfFace(f);}catch(_){}if(!c)continue;
    const w=P.clone().sub(c.p),t=w.dot(c.axis),rad=w.clone().addScaledVector(c.axis,-t),rho=rad.length();if(Math.abs(rho-c.r)>0.05||rho<1e-9)continue;
    // 円筒面の範囲（軸方向）に入っているか: 面の上の点として体に当たるかで見る
    const foot=c.p.clone().addScaledVector(c.axis,t);const p0=foot.clone().addScaledVector(rad.clone().normalize(),c.r);b.mesh.updateMatrixWorld(true);
    const hitFrom=n=>{const rc=new THREE.Raycaster(p0.clone().addScaledVector(n,2),n.clone().negate(),0,4);const h=rc.intersectObject(b.mesh,false);return h.length&&Math.abs(h[0].distance-2)<0.1;};
    let N=rad.clone().normalize();if(!hitFrom(N)){N.negate();if(!hitFrom(N))continue;} // 外向き（体の外側）を法線にする（パイプの内面なら軸へ向かう）
    if(!best)best={b,f,N,p0,cyl:{p:c.p.toArray(),axis:c.axis.toArray(),r:c.r}};}
  return best;}
let ckLastSite=null;
function ckHoleSite(p,planeMsg){ckLastSite=null; // 平面なら今までと同じ b・N・p0。平面から離れていて円筒の側面の上なら円筒
  const P=vec(need(p,'point'));let f=null,err=null;try{f=pickFace(p.point,p.body,p.tol);}catch(e){err=e;}
  const onPlane=f&&f.f.planar&&Math.abs(P.clone().sub(f.f.center).dot(f.f.normal))<0.05;
  if(!onPlane){let c=null;try{c=OCCT?ckCylSite(p.point,p.body):null;}catch(_){}if(c)return(ckLastSite={b:c.b,N:c.N,p0:c.p0,cyl:c.cyl,f:c.f});}
  if(err)throw err;if(!f.f.planar)throw new Error(planeMsg);
  const N=f.f.normal.clone().normalize();return{b:f.b,N,p0:P.clone().addScaledVector(N,-P.clone().sub(f.f.center).dot(N)),f};}
reg({id:'hole',group:'feature',summary:'平らな面に穴を開ける。point は面の上の点（穴の中心）。type: simple=丸穴 / cbore=座ぐり（ボルトの頭を沈める段つき）/ csink=皿穴（円すい）。depth を省くと貫通。thread:"M6" で下穴径が自動に決まり、ねじ穴として記録される（穴表と図面に M6x1.0 が出る）。対象の体だけを削る',
  params:{point:'[x,y,z] 面の上の穴の中心',body:'体(省略=点に近い面の体)',dia:'穴径 mm（thread があれば省略可=下穴径）',thread:'"M6" や "M8x1.0"（ねじ穴）',depth:'深さ mm（省略か "through"=貫通）',type:'simple|cbore|csink',cbDia:'座ぐりの径(既定 穴径x1.8)',cbDepth:'座ぐりの深さ(既定 穴径x0.8)',csDia:'皿の径(既定 穴径x2)',csAngle:'皿の開き角度°(既定90)'},
  example:{point:[10,12,5],dia:5,type:'cbore',cbDia:9,cbDepth:5},
  run(p){const site=ckHoleSite(p,'穴を開けるのは平らな面か円筒の側面だけ（曲面は inspect.faces で面を選ぶ）');
    const b=site.b,N=site.N,d=N.clone().negate();const P=vec(p.point);const p0=site.p0;
    const thread=p.thread?parseThread(p.thread):null;const dia=p.dia!==undefined?+p.dia:(thread?thread.tapDrill:NaN);if(!(dia>0))throw new Error('dia（穴径 mm）か thread が要る');
    const type=p.type||'simple';if(!['simple','cbore','csink'].includes(type))throw new Error('type は simple/cbore/csink');
    const{corners}=bboxCorners(b);const ext=Math.max(...corners.map(c=>c.clone().sub(p0).dot(d)));
    const through=p.depth===undefined||p.depth==='through';const depth=through?ext:+p.depth;if(!(depth>0))throw new Error('depth は正の数（省略か through で貫通）');
    if(!through&&depth>ext+1e-6)throw new Error('深さ '+depth+' は体の厚み '+round(ext,3)+' を超える（貫通にするなら depth を省く）');
    const eps=1,startO=p0.clone().addScaledVector(N,eps);const cnt0=bodies.length;
    const cut=(tool,meta)=>{const tb=lastBody();if(!runOp({type:'bodyop',op:'subtract',bodyIdxs:[idxOf(b),idxOf(tb)],hole:meta}))throw new Error('穴を開けられない（体からはみ出す・他の体と重なる？）');};
    const mkCyl=(r,len,name)=>{const sk=frameSketch(startO,d,[{type:'circle',cx:0,cy:0,r}],name);if(!runOp({type:'extrude',sketchId:sk.id,depth:len,mode:'new',label:name}))throw new Error('穴の道具を作れない');return sk;};
    const common={kind:'hole',type,through,p:p0.toArray().map(x=>round(x,4)),d:d.toArray().map(x=>round(x,4)),...(site.cyl?{surf:'cylinder',cyl:{p:site.cyl.p.map(x=>round(x,4)),axis:site.cyl.axis.map(x=>round(x,6)),r:round(site.cyl.r,4)}}:{})};
    const tl=thread?(thread.name+(through?'':' ↧'+depth)):('\u00D8'+round(dia,3)+(through?'':' ↧'+depth));
    const diag=bboxCorners(b).bb.getSize(new THREE.Vector3()).length();
    const main=mkCyl(dia/2,eps+(through?Math.max(ext+1,20*diag,2000):depth),'穴の道具'); // 貫通は「突き抜け」: 板厚をあとで変えても貫通のまま（パラメータ・構成表に追従）
    cut(null,Object.assign({},common,{part:'main',dia:round(dia,4),depth:through?null:depth,thread:thread?thread.name:null,tapDrill:thread?thread.tapDrill:null,sketchId:main.id,label:tl}));
    if(type==='cbore'){const cbD=p.cbDia!==undefined?+p.cbDia:round(dia*1.8,3),cbH=p.cbDepth!==undefined?+p.cbDepth:round(dia*0.8,3);if(!(cbD>dia))throw new Error('cbDia は穴径より大きく');if(!(cbH>0&&cbH<depth))throw new Error('cbDepth は 0 より大きく穴の深さより浅く');
      const sk=mkCyl(cbD/2,eps+cbH,'座ぐりの道具');cut(null,Object.assign({},common,{part:'cbore',dia:cbD,depth:cbH,sketchId:sk.id,label:'\u00D8'+cbD+' ↧'+cbH}));}
    if(type==='csink'){const csD=p.csDia!==undefined?+p.csDia:round(dia*2,3),ang=p.csAngle!==undefined?+p.csAngle:90;if(!(csD>dia))throw new Error('csDia は穴径より大きく');if(!(ang>10&&ang<170))throw new Error('csAngle は 10〜170°');
      const t=Math.tan(ang*Math.PI/360),h=(csD-dia)/2/t;if(!(h<depth))throw new Error('皿の深さ '+round(h,2)+' が穴の深さを超える');
      const rA=csD/2+eps*t,A=frameSketch(startO,d,[{type:'circle',cx:0,cy:0,r:rA}],'皿穴 上'),B=frameSketch(p0.clone().addScaledVector(d,h),d,[{type:'circle',cx:0,cy:0,r:dia/2}],'皿穴 下');
      if(!runOp({type:'loft',sections:[{kind:'sketch',sketchId:A.id},{kind:'sketch',sketchId:B.id}],label:'皿穴の道具'}))throw new Error('皿穴の道具を作れない');
      cut(null,Object.assign({},common,{part:'csink',dia:csD,depth:round(h,3),csAngle:ang,sketchId:A.id,label:'皿 \u00D8'+csD}));}
    const note=(typeof circleMode!=='undefined'&&circleMode!=='arc')?'この体は円を64角形で作っている。STEP で穴として渡すなら project.circles を arc に（履歴を作り直す）':null;
    return{body:b.name,center:p0.toArray().map(x=>round(x,3)),axis:d.toArray().map(x=>round(x,3)),dia:round(dia,4),through,depth:through?round(ext,3):depth,type,thread,note,bodies:bodies.length-cnt0,...(site.cyl?{surface:'cylinder'}:{})};}});
// ---- 面の分割・面の置換（2026-12-18 第6波 C）。計算は index.html の coreFaceSplit / coreFaceReplace（履歴の操作 facesplit / facereplace）。失敗の理由は ckFaceLastError
function ckFaceSig(f){return{kind:'occtFace',bodyIdx:idxOf(f.b),faceIndex:f.b.occtFaces.indexOf(f.f),p:f.f.center.toArray(),n:f.f.normal.toArray()};}
reg({id:'face.split',group:'feature',summary:'体の形を変えずに、1つの面を線か平面で2つ以上の面に分ける。分けた面は別の面として、あとで片方だけ face.offset で押し引き・draft で傾け・色を付けられる。by は {plane:{point,normal}}（平面で切る）／{line:[[x,y,z],[x,y,z]]}（2点を通る線。面に垂直に投影して面を横切る）／{sketch:スケッチid}（閉じた輪郭を面へ投影して囲んだ所を分ける）。平面・線は面の縁から縁まで届く必要がある。曲面（円筒など）も平面で分けられる。注意: 分けたあとに体どうしの足し引き（合体・穴など）をすると、同じ平面上の面は自動で1つにまとまり、分割線が消えることがある',
  params:{face:'[x,y,z] 分ける面の上の点',body:'体（省略=点にいちばん近い面の体）',by:'{plane:{point:[x,y,z],normal:[x,y,z]}} | {line:[[x,y,z],[x,y,z]]} | {sketch:id}',shift:'mm 平面・線を法線方向へずらす量（履歴の数値編集で動かせる）'},
  example:{face:[50,20,-30],by:{plane:{point:[30,0,0],normal:[1,0,0]}}},
  run(p){const f=pickFace(need(p,'face'),p.body,p.tol);const by=need(p,'by');const b=f.b;needBrep(b);const sig=ckFaceSig(f);
    const n0=b.occtFaces.length,v0=massProps(b).volume;let ok=false;
    if(by.sketch!==undefined){const sk=skById(by.sketch);ok=runOp({type:'projectsplit',sketchId:sk.id,face:sig});if(!ok)throw new Error('スケッチの輪郭を面へ投影して分けられなかった（閉じた輪郭が要る。面に向かい合う平面のスケッチにする）');
      const pieces=b.occtFaces.slice(n0).map(it=>({point:it.center.toArray().map(x=>round(x,3)),normal:it.normal.toArray().map(x=>round(x,3))}));
      return{body:b.name,faces_before:n0,faces_after:b.occtFaces.length,added_faces:b.occtFaces.length-n0,volume_before_mm3:round(v0,3),volume_after_mm3:round(massProps(b).volume,3),by:'sketch'};}
    const op={type:'facesplit',bodyIdx:idxOf(b),face:sig,shift:num(p.shift,0)};
    if(by.plane){op.mode='plane';op.point=vec(need(by.plane,'point')).toArray();op.normal=vec(need(by.plane,'normal')).toArray();}
    else if(by.line){if(!Array.isArray(by.line)||by.line.length!==2)throw new Error('by.line は [[x,y,z],[x,y,z]] の2点');op.mode='line';op.a=vec(by.line[0]).toArray();op.b=vec(by.line[1]).toArray();}
    else throw new Error('by は plane / line / sketch のどれか');
    if(!runOp(op))throw new Error(ckFaceLastError||'面を分けられなかった');
    const L=ckFaceLast||{};return{body:b.name,faces_before:L.faces_before,faces_after:L.faces_after,added_faces:(L.faces_after||0)-(L.faces_before||0),original_area_mm2:round(L.original_area_mm2,3),new_faces:(L.pieces||[]).map(x=>({point:x.point.map(v=>round(v,3)),normal:x.normal.map(v=>round(v,3)),area_mm2:round(x.area_mm2,3),planar:x.planar})),volume_before_mm3:round(L.volume_before_mm3,3),volume_after_mm3:round(L.volume_after_mm3,3),valid:L.valid,note:'new_faces の point は面の中心。face.offset などの face にそのまま使える'};}});
reg({id:'face.replace',group:'feature',summary:'平らな面（複数可）を、別の面の位置まで伸ばす／切り詰める（面の置換）。隣の面は新しい面まで自然に伸び縮みする。with は {plane:{point,normal}}（平面）／{cylinder:{point,axis,radius}}（円筒の面。体が円筒の内側にあれば凸、外側なら凹の面になる）／{sphere:{center,radius}}（球の面）／{body:体, face:[x,y,z]}（他の体の面。平面・円筒・球の面に対応。その面の延長まで）。置換先が、置き換える面の延長上で体と交わらない時は理由を付けて断る。置き換えられるのは平らな面だけ',
  params:{faces:'[[x,y,z],...] 置き換える面の上の点（同じ体の面）',body:'体（省略=点にいちばん近い面の体）',with:'{plane:{point,normal}} | {cylinder:{point,axis,radius}} | {sphere:{center,radius}} | {body:体,face:[x,y,z]}',shift:'mm 置換先を法線（円筒・球は半径）方向へずらす量（履歴の数値編集で動かせる）'},
  example:{faces:[[50,20,-30]],with:{plane:{point:[50,22,-30],normal:[0,1,-0.1]}}},
  run(p){const pts=need(p,'faces');if(!Array.isArray(pts)||!pts.length)throw new Error('faces は点の配列');const w=need(p,'with');
    const fs=pts.map(q=>pickFace(q,p.body,p.tol));const b=fs[0].b;if(fs.some(x=>x.b!==b))throw new Error('置き換える面は同じ体の面にする');needBrep(b);
    const sigs=fs.map(ckFaceSig);let wi;
    if(w.plane)wi={kind:'plane',point:vec(need(w.plane,'point')).toArray(),normal:vec(need(w.plane,'normal')).toArray()};
    else if(w.cylinder)wi={kind:'cylinder',point:vec(need(w.cylinder,'point')).toArray(),axis:vec(need(w.cylinder,'axis')).toArray(),radius:num(w.cylinder.radius,NaN)};
    else if(w.sphere)wi={kind:'sphere',center:vec(need(w.sphere,'center')).toArray(),radius:num(w.sphere.radius,NaN)};
    else if(w.body!==undefined){const ob=bodyOf(w.body);needBrep(ob);if(ob===b)throw new Error('置換先は別の体にする');const of=pickFace(need(w,'face'),idxOf(ob),p.tol);wi={kind:'body',bodyIdx:idxOf(ob),face:ckFaceSig(of)};}
    else throw new Error('with は plane / cylinder / sphere / body のどれか');
    if((wi.kind==='cylinder'||wi.kind==='sphere')&&!(wi.radius>0))throw new Error('radius は正の数');
    const v0=massProps(b).volume;
    if(!runOp({type:'facereplace',bodyIdx:idxOf(b),faces:sigs,with:wi,shift:num(p.shift,0)}))throw new Error(ckFaceLastError||'面を置き換えられなかった');
    const L=ckFaceLast||{};return{body:b.name,replaced_faces:L.replaced_faces,replaced_area_mm2:round(L.replaced_area_mm2,3),volume_before_mm3:round(L.volume_before_mm3,3),volume_after_mm3:round(L.volume_after_mm3,3),volume_change_mm3:round(L.volume_change_mm3,3),faces_after:L.faces_after,target:L.target,valid:L.valid};}});
reg({id:'draft',group:'feature',summary:'抜き勾配（型から抜きやすくする傾き）。faces は傾ける面の上の点。pull は引き抜き方向（既定 +Y）。neutral は動かさない面（pull に垂直）が通る点。省略は体の pull 側と反対の端（底）。angle>0 で外向きの壁は pull 方向へ細くなる',
  params:{body:'体',faces:'[[x,y,z],...] 傾ける面の上の点',angle:'度(0.1〜45)',pull:'[x,y,z] 引き抜き方向(既定 [0,1,0])',neutral:'[x,y,z] 動かさない面が通る点'},example:{faces:[[20,10,0]],angle:3,pull:[0,1,0]},
  run(p){const b=bodyOf(p.body);needBrep(b);const faces=need(p,'faces');if(!Array.isArray(faces)||!faces.length)throw new Error('faces は点の配列');const ang=num(p.angle,NaN);if(!(Math.abs(ang)>=0.1&&Math.abs(ang)<=45))throw new Error('angle は 0.1〜45 度');
    const pull=p.pull?vec(p.pull).normalize():new THREE.Vector3(0,1,0);let neutral;
    if(p.neutral)neutral=vec(p.neutral);else{const{corners}=bboxCorners(b);neutral=corners.reduce((a,c)=>c.dot(pull)<a.dot(pull)?c:a,corners[0]).clone();}
    const sigs=faces.map(q=>{const f=pickFace(q,idxOf(b),p.tol);if(!f.f.planar&&!f.f.normal)throw new Error('この面は傾けられない');return{kind:'occtFace',bodyIdx:idxOf(b),faceIndex:b.occtFaces.indexOf(f.f),p:f.f.center.toArray(),n:f.f.normal.toArray()};});
    const v0=massProps(b).volume;if(!runOp({type:'draft',bodyIdx:idxOf(b),faces:sigs,angle:ang,pull:pull.toArray(),neutral:neutral.toArray()}))throw new Error('抜き勾配を付けられない（面が pull と平行すぎる・中立面をまたぐ面・隣の面と干渉）');
    return{faces:sigs.length,angle:ang,pull:pull.toArray().map(x=>round(x,3)),neutral:neutral.toArray().map(x=>round(x,3)),volume_before_mm3:round(v0,1),volume_after_mm3:round(massProps(b).volume,1)};}});
// ---- 規格部品（ボルト・ナット・ワッシャ）2026-12-18 第7波 A ------------------------------------------------------
// 寸法は ISO の公称寸法。値が確かな呼びだけを表に入れる（M3〜M20）。形は B-rep（押し出し・回転・合体・引き算）で作る。ねじ山の螺旋は作らない。
const FS_SIZES=['M3','M4','M5','M6','M8','M10','M12','M14','M16','M20'];
const FS_T={ // 呼び: [P, 六角ボルト s,k, 六穴付き dk,k,s,t, 六角ナット s,m, 平座金 d1,d2,h, 通し穴 精,中,粗, 長さの最小,最大]
  M3:[0.5,5.5,2,5.5,3,2.5,1.3,5.5,2.4,3.2,7,0.5,3.2,3.4,3.6,6,40],
  M4:[0.7,7,2.8,7,4,3,2,7,3.2,4.3,9,0.8,4.3,4.5,4.8,8,50],
  M5:[0.8,8,3.5,8.5,5,4,2.5,8,4.7,5.3,10,1,5.3,5.5,5.8,10,60],
  M6:[1,10,4,10,6,5,3,10,5.2,6.4,12,1.6,6.4,6.6,7,10,80],
  M8:[1.25,13,5.3,13,8,6,4,13,6.8,8.4,16,1.6,8.4,9,10,16,100],
  M10:[1.5,16,6.4,16,10,8,5,16,8.4,10.5,20,2,10.5,11,12,20,120],
  M12:[1.75,18,7.5,18,12,10,6,18,10.8,13,24,2.5,13,13.5,14.5,25,120],
  M14:[2,21,8.8,21,14,12,7,21,12.8,15,28,2.5,15,15.5,16.5,30,120],
  M16:[2,24,10,24,16,14,8,24,14.8,17,30,3,17,17.5,18.5,30,120],
  M20:[2.5,30,12.5,30,20,17,10,30,18,21,37,3,21,22,24,40,120]};
const FS_LEN=[3,4,5,6,8,10,12,16,20,25,30,35,40,45,50,55,60,65,70,80,90,100,110,120];
const FS_TYPES={hex_bolt:'六角ボルト',socket_cap:'六角穴付きボルト',hex_nut:'六角ナット',washer:'平座金'};
const FS_STD={hex_bolt:'ISO 4017 / JIS B 1180',socket_cap:'ISO 4762 / JIS B 1176',hex_nut:'ISO 4032 / JIS B 1181 1種',washer:'ISO 7089 / JIS B 1256'};
const FS_STEEL=7.85; // g/cm3
function fsDims(type,size){
  const r=FS_T[size];if(!r)throw new Error('呼び「'+size+'」は表に無い（'+FS_SIZES.join('/')+'）');const P=r[0];
  const o={type,typeName:FS_TYPES[type],size,standard:FS_STD[type],pitch:P,d:+size.slice(1)};
  if(type==='hex_bolt'){o.s=r[1];o.k=r[2];}
  else if(type==='socket_cap'){o.dk=r[3];o.k=r[4];o.s=r[5];o.t=r[6];}
  else if(type==='hex_nut'){o.s=r[7];o.m=r[8];}
  else if(type==='washer'){o.d1=r[9];o.d2=r[10];o.h=r[11];}
  else throw new Error('type は hex_bolt / socket_cap / hex_nut / washer');
  if(type==='hex_bolt'||type==='socket_cap'){o.lengths=FS_LEN.filter(x=>x>=r[15]&&x<=r[16]);o.minorDia=round(o.d-1.22687*P,3);}
  o.clearance={fine:r[12],medium:r[13],coarse:r[14]};return o;}
const fsName=(type,size,L)=>FS_TYPES[type]+' '+size+((type==='hex_bolt'||type==='socket_cap')?'×'+L:'');
function fsU(a){const r=Math.abs(a.y)>0.9?new THREE.Vector3(1,0,0):new THREE.Vector3(0,1,0);return r.addScaledVector(a,-r.dot(a)).normalize();}
const fsHex=(s)=>{const R=s/Math.sqrt(3);return[0,1,2,3,4,5].map(i=>[R*Math.cos(i*Math.PI/3),R*Math.sin(i*Math.PI/3)]);};
function fsPrism(O,a,shapes,depth,label){const sk=wFrame(O,a,fsU(a),shapes,label);return plExtrude(sk,depth,false,label);}
function fsRev(O,a,pts,label){ // 軸 a のまわりに回転。スケッチの縦軸(V)を a に合わせる
  const u=fsU(a),n=u.clone().cross(a).normalize();const sk=wFrame(O,n,u,[{type:'poly',pts,closed:false}],label);
  if(!runOp({type:'revolve',sketchId:sk.id,deg:360,label}))throw new Error(label+'を回転で作れない');return lastBody();}
// 面取り(30°)の包絡体: 六角柱と交差させると、角が円すい状に落ちる。top/bottom は面取りする側
function fsChamfer(b,O,a,s,len,top,bottom,label){const r0=s/2,R=s/Math.sqrt(3)+0.02,hc=(R-r0)*Math.tan(Math.PI/6);
  const pts=[[0,0]];if(bottom){pts.push([r0,0],[R,hc]);}else pts.push([R,0]);if(top){pts.push([R,len-hc],[r0,len]);}else pts.push([R,len]);pts.push([0,len]);
  const env=fsRev(O,a,pts,label+' 面取り');return wOp('intersect',b,env);}
function fsUnion(a,b,name,meta){return wOp('union',a,b,Object.assign({name},meta?{fastener:meta}:{}));}
function fsBuild(type,size,L,O,a,opt){
  const D=fsDims(type,size),name=fsName(type,size,L),meta={type,size,length:L||null,standard:D.standard};opt=opt||{};let b;
  if(type==='hex_nut'){b=fsPrism(O,a,[{type:'poly',pts:fsHex(D.s),closed:true}],D.m,name);b=fsChamfer(b,O,a,D.s,D.m,true,true,name);
    const bore=fsPrism(O.clone().addScaledVector(a,-1),a,[{type:'circle',cx:0,cy:0,r:D.d/2}],D.m+2,name+' 穴');b=wOp('subtract',b,bore,{fastener:meta});}
  else if(type==='washer'){b=fsPrism(O,a,[{type:'circle',cx:0,cy:0,r:D.d2/2}],D.h,name);
    const bore=fsPrism(O.clone().addScaledVector(a,-1),a,[{type:'circle',cx:0,cy:0,r:D.d1/2}],D.h+2,name+' 穴');b=wOp('subtract',b,bore,{fastener:meta});}
  else{const Oh=O.clone().addScaledVector(a,-D.k);let head;
    if(type==='hex_bolt'){head=fsPrism(Oh,a,[{type:'poly',pts:fsHex(D.s),closed:true}],D.k,name);head=fsChamfer(head,Oh,a,D.s,D.k,true,false,name);}
    else{head=fsPrism(Oh,a,[{type:'circle',cx:0,cy:0,r:D.dk/2}],D.k,name);
      const sock=fsPrism(Oh.clone().addScaledVector(a,-1),a,[{type:'poly',pts:fsHex(D.s),closed:true}],D.t+1,name+' 六角穴');head=wOp('subtract',head,sock);}
    const cosm=opt.threadDetail==='cosmetic';let sh;
    if(!cosm){sh=fsPrism(O,a,[{type:'circle',cx:0,cy:0,r:D.d/2}],L,name+' 軸');}
    else{const P=D.pitch,b0=(type==='socket_cap'&&L>2*D.d+12)?L-(2*D.d+12):P/2; // ねじ部=谷径の円柱。ねじ径の短い輪を、ねじの始まりと先端に置く
      sh=fsPrism(O,a,[{type:'circle',cx:0,cy:0,r:D.d/2}],b0,name+' 軸');
      const core=fsPrism(O.clone().addScaledVector(a,b0),a,[{type:'circle',cx:0,cy:0,r:D.minorDia/2}],L-b0-P/2,name+' 谷');sh=fsUnion(sh,core,name);
      const tip=fsPrism(O.clone().addScaledVector(a,L-P/2),a,[{type:'circle',cx:0,cy:0,r:D.d/2}],P/2,name+' 先端');sh=fsUnion(sh,tip,name);}
    b=fsUnion(head,sh,name,Object.assign({},meta,{threadDetail:cosm?'cosmetic':'none'}));}
  return{body:b,name,dims:D};}
function fsInfo(b,name,D,extra){const mp=massProps(b),v=mp.volume;return Object.assign({body:b.name,index:idxOf(b),name,standard:D.standard,volume_mm3:round(v,3),mass_g:round(v/1000*FS_STEEL,4),dims:D,bbox:bboxOf(b)},extra||{});}
function fsMk(type,size,L,O,a,opt){const r=fsBuild(type,size,L,O,a,opt);
  const c=REG.get('component.create').run({name:r.name,bodies:[idxOf(r.body)]});return Object.assign(r,{component:c.name});}
function fsPickLen(D,need){return (D.lengths||FS_LEN).find(x=>x>=need-1e-9);}
reg({id:'fastener.standards',group:'feature',readonly:true,summary:'規格部品（ボルト・ナット・座金）の寸法表。type（hex_bolt=六角ボルト/socket_cap=六角穴付きボルト/hex_nut=六角ナット/washer=平座金）と size（M6 など）を渡すと、その寸法と規格名を返す。省略すると一覧',
  params:{type:'hex_bolt|socket_cap|hex_nut|washer(省略=全種類)',size:'M3〜M20(省略=全部)',query:'名前や規格での絞り込み'},example:{type:'hex_bolt',size:'M8'},
  run(p){const types=p.type?[p.type]:Object.keys(FS_TYPES),sizes=p.size?[String(p.size)]:FS_SIZES;if(p.type&&!FS_TYPES[p.type])throw new Error('type は '+Object.keys(FS_TYPES).join('/'));
    let rows=[];for(const t of types)for(const s of sizes)rows.push(fsDims(t,s));
    if(p.query){const q=String(p.query).toLowerCase();rows=rows.filter(r=>(r.typeName+' '+r.standard+' '+r.size+' '+r.type).toLowerCase().includes(q));}
    return{count:rows.length,rows,sizes:FS_SIZES,lengthSeries:FS_LEN,note:'ISO の公称寸法。ねじ山は作らない（threadDetail:"cosmetic" で谷径の円柱を作る）。ばね座金は未対応'};}});
reg({id:'fastener.create',group:'feature',summary:'規格部品（六角ボルト・六角穴付きボルト・六角ナット・平座金）を寸法表から作って置く。position はボルトなら頭の下面の中心、ナット・座金なら底面の中心。axis はボルトの先が向く方向（ナット・座金は厚みが伸びる方向）。ボルトの length は首下長さ（標準系列以外も可。警告が付く）。threadDetail:"none"=ねじ径の円柱（既定）/"cosmetic"=ねじ部を谷径の円柱にして、ねじ径の短い輪を付ける。成分（component）にもなり、部品表に「六角ボルト M8×30」のように載る',
  params:{type:'hex_bolt|socket_cap|hex_nut|washer',size:'M6 など',length:'首下長さ mm（ボルトのみ）',position:'[x,y,z] 既定[0,0,0]',axis:'[x,y,z] 既定[0,1,0]',threadDetail:'none|cosmetic',name:'成分の名前(省略=規格の呼び名)'},
  example:{type:'hex_bolt',size:'M8',length:30,position:[0,0,0],axis:[0,1,0]},
  run(p){const type=need(p,'type'),size=String(need(p,'size')),D=fsDims(type,size),isB=type==='hex_bolt'||type==='socket_cap';let L=null;const warnings=[];
    if(isB){L=num(p.length,NaN);if(!(L>0))throw new Error('ボルトは length（首下長さ mm）が要る。標準系列: '+D.lengths.join(','));if(!D.lengths.includes(L))warnings.push('長さ '+L+' は標準系列ではない（標準: '+D.lengths.join(',')+'）');}
    const td=p.threadDetail||'none';if(!['none','cosmetic'].includes(td))throw new Error('threadDetail は none/cosmetic');
    const a=(p.axis?vec(p.axis):new THREE.Vector3(0,1,0));if(a.length()<1e-9)throw new Error('axis は 0 でない向き');a.normalize();const O=p.position?vec(p.position):new THREE.Vector3();
    const r=fsMk(type,size,L,O,a,{threadDetail:td});if(p.name){const c=components.find(x=>x.name===r.name&&x.idxs.includes(r.body.colorIdx));if(c)c.name=String(p.name).slice(0,120);}
    return fsInfo(r.body,r.name,D,{length:L,threadDetail:td,component:p.name||r.component,warnings,position:O.toArray().map(x=>round(x,3)),axis:a.toArray().map(x=>round(x,4))});}});
function fsFindHole(P,N,tol){let best=null;for(const o of ops){const h=o.hole;if(!h||h.part!=='main'||!h.p||!h.d)continue;
  const hp=new THREE.Vector3().fromArray(h.p),d=hp.clone().sub(P);const ax=new THREE.Vector3().fromArray(h.d).normalize(),perp=d.clone().addScaledVector(ax,-d.dot(ax)).length();
  if(perp<=tol&&(!best||perp<best.perp))best={hole:h,perp,along:d.dot(ax)};}return best;}
reg({id:'fastener.assemble',group:'feature',summary:'穴の位置にボルト・座金・ナットを一度に組む。point は板の面（ボルトを入れる側）の上の穴の中心。穴がまだ無ければ通し穴（fit: fine=精級/medium=中級/coarse=粗級、ISO 273）を開ける（makeHole 既定 true）。板厚（clamp 省略=面の向かい側から測る）から、首下長さを標準系列で自動に選ぶ（先端がナットから1〜3山出る）。headWasher:true で頭の下にも座金。ねじ穴（hole の thread）の場合は mode:"tapped"（ナット・座金なし。穴の深さ以内の長さ）',
  params:{point:'[x,y,z] 面の上の穴の中心',body:'板の体(省略=点に近い面の体)',size:'M8 など（省略=既存の穴の thread から）',type:'hex_bolt|socket_cap(既定hex_bolt)',fit:'fine|medium|coarse(既定medium)',makeHole:'false=穴を開けない(既定 true。既にその位置に穴があれば開けない)',washer:'false=ナット側の座金なし(既定 true)',headWasher:'true=頭の下にも座金(既定 false)',clamp:'締め付ける厚み mm(省略=板厚)',length:'首下長さを指定する時',mode:'through|tapped(既定 through)'},
  example:{point:[0,10,0],size:'M8',fit:'medium'},
  run(p){const f=pickFace(need(p,'point'),p.body,p.tol);if(!f.f.planar)throw new Error('平らな面の上の点を指す');const b=f.b,N=f.f.normal.clone().normalize(),P=vec(p.point),P0=P.clone().addScaledVector(N,-P.clone().sub(f.f.center).dot(N)),a=N.clone().negate();
    const ex=fsFindHole(P0,N,0.5);const type=p.type||'hex_bolt';if(!['hex_bolt','socket_cap'].includes(type))throw new Error('type は hex_bolt / socket_cap');
    const size=p.size?String(p.size):(ex&&ex.hole.thread?ex.hole.thread.replace(/x.*$/,''):null);if(!size)throw new Error('size（M8 など）が要る');const D=fsDims(type,size);
    const mode=p.mode||(ex&&ex.hole.thread?'tapped':'through');if(!['through','tapped'].includes(mode))throw new Error('mode は through/tapped');
    const plate=p.clamp!==undefined?+p.clamp:plPlateThickness(b,P0,N);if(!(plate>0))throw new Error('板厚が測れない。clamp（mm）を渡す');
    const fit=p.fit||'medium';if(!['fine','medium','coarse'].includes(fit))throw new Error('fit は fine/medium/coarse');const clr=D.clearance[fit];const cnt0=bodies.length;const warnings=[];let hole=null;
    if(mode==='through'&&(p.makeHole!==false)&&!ex){hole=REG.get('hole').run({point:P0.toArray(),body:idxOf(b),dia:clr});}
    else if(ex&&mode==='through'){if(!(ex.hole.dia>=D.d-1e-9))throw new Error('既存の穴 Ø'+ex.hole.dia+' が '+size+' のボルトより細い');hole={existing:true,dia:ex.hole.dia};}
    const hw=p.headWasher===true?FS_T[size][11]:0;const WD=fsDims('washer',size),ND=fsDims('hex_nut',size);const useW=mode==='through'&&p.washer!==false,wh=useW?WD.h:0,nm=mode==='through'?ND.m:0;const parts=[];
    let L;if(p.length!==undefined)L=+p.length;
    else if(mode==='tapped'){const depth=ex&&ex.hole.depth?ex.hole.depth:plate;const cand=D.lengths.filter(x=>x<=depth-hw+1e-9);L=cand.length?cand[cand.length-1]:null;if(!L)throw new Error('穴の深さ '+depth+' に入る標準長さが無い');}
    else{L=fsPickLen(D,hw+plate+wh+nm+1.0*D.pitch);if(!L)throw new Error('必要な首下長さ '+round(hw+plate+wh+nm+D.pitch,2)+' mm が標準系列（最大 '+D.lengths[D.lengths.length-1]+'）を超える。length を指定する');}
    const Ob=P0.clone().addScaledVector(a,hw);
    if(hw>0)parts.push(fsMk('washer',size,null,P0,a));
    parts.push(fsMk(type,size,L,Ob,a,{threadDetail:'none'}));
    let z=hw+plate;if(mode==='through'){if(useW){parts.push(fsMk('washer',size,null,P0.clone().addScaledVector(a,z),a));z+=wh;}parts.push(fsMk('hex_nut',size,null,P0.clone().addScaledVector(a,z),a));}
    const protr=L-(hw>0?0:0)-(mode==='through'?plate+wh+nm:plate);const stick=mode==='through'?round(protr,3):null;if(mode==='through'&&(protr<D.pitch-1e-9||protr>3*D.pitch+1e-9))warnings.push('先端の出が '+round(protr/D.pitch,2)+' 山（目安 1〜3 山）');
    const mass=parts.reduce((s,x)=>s+massProps(x.body).volume/1000*FS_STEEL,0);
    return{size,type,length:L,mode,fit,clearance_hole_dia:clr,plate_mm:round(plate,3),protrusion_mm:stick,protrusion_pitches:stick!==null?round(protr/D.pitch,3):null,hole,
      parts:parts.map(x=>({name:x.name,body:x.body.name,index:idxOf(x.body),volume_mm3:round(massProps(x.body).volume,3)})),mass_g:round(mass,3),standard:[D.standard,FS_STD.hex_nut,FS_STD.washer].join(' / '),warnings,
      axis:a.toArray().map(x=>round(x,4)),bodies:bodies.length-cnt0};}});
reg({id:'fastener.suggest',group:'feature',readonly:true,summary:'穴に合うボルトを提案する。point は板の面の上の穴の中心。hole で作った穴（ねじ穴なら thread）を探して、呼び・長さ・通し穴の径の関係を返す',
  params:{point:'[x,y,z] 穴の中心',body:'板の体'},example:{point:[0,10,0]},
  run(p){const f=pickFace(need(p,'point'),p.body,p.tol),N=f.f.normal.clone().normalize(),P=vec(p.point),P0=P.clone().addScaledVector(N,-P.clone().sub(f.f.center).dot(N));const ex=fsFindHole(P0,N,0.5);const plate=plPlateThickness(f.b,P0,N);
    if(!ex)return{found:false,plate_mm:plate?round(plate,3):null,note:'この位置に hole がない。size を決めて fastener.assemble（穴も開ける）'};
    const h=ex.hole;let size=null;if(h.thread)size=h.thread.replace(/x.*$/,'');else{for(const s of FS_SIZES){const c=FS_T[s];if(h.dia>=c[12]-1e-9&&h.dia<=c[14]+1e-9){size=s;break;}}}
    if(!size)return{found:true,hole:{dia:h.dia,thread:h.thread||null},suggestion:null,note:'穴径に合う規格の呼びが無い'};const D=fsDims('hex_bolt',size);
    const tapped=!!h.thread,L=tapped?(D.lengths.filter(x=>x<=(h.depth||plate)).pop()||null):(plate?fsPickLen(D,plate+fsDims('washer',size).h+fsDims('hex_nut',size).m+D.pitch):null);
    return{found:true,hole:{dia:h.dia,thread:h.thread||null,depth:h.depth||null},suggestion:{type:'hex_bolt',size,length:L,mode:tapped?'tapped':'through',name:fsName('hex_bolt',size,L),clearance:D.clearance},plate_mm:plate?round(plate,3):null};}});
reg({id:'rib',group:'feature',summary:'リブ（補強の薄い板）。面（plane+offset か frame）の上に、リブの線 points（開いた折れ線）と厚み thickness を決めると、線を体のほうへ伸ばした板が、体の外接箱の中で体に合体する（コーナーの補強向け）。dir を省くと体の中心へ向かう向き',
  params:{body:'体',plane:'floor|front|side',offset:'面のずれ mm',frame:'{origin,n,u}（plane の代わり）',points:'[[u,v],[u,v],...] リブの線（スケッチ面の座標。2点以上）',thickness:'板厚 mm（面の両側へ半分ずつ）',dir:'[du,dv] 線を伸ばす向き（省略=体の中心側）',reach:'伸ばす長さ mm（省略=体の大きさ）'},
  example:{plane:'front',offset:20,points:[[5,30],[30,5]],thickness:4},
  run(p){const b=bodyOf(p.body);needBrep(b);const pts=need(p,'points');if(!Array.isArray(pts)||pts.length<2)throw new Error('points は2点以上');const t=num(p.thickness,NaN);if(!(t>0))throw new Error('thickness は正の数');
    const{bb,corners}=bboxCorners(b);const diag=bb.getSize(new THREE.Vector3()).length();const reach=p.reach!==undefined?+p.reach:diag;
    const skp={shapes:[{type:'poly',pts:pts.map(q=>[+q[0],+q[1]]),closed:false}]};if(p.plane)skp.plane=p.plane;if(p.offset!==undefined)skp.offset=p.offset;if(p.frame)skp.frame=p.frame;if(!p.plane&&!p.frame)throw new Error('plane か frame が要る');
    const sk0=REG.get('sketch.create').run(skp);const sk=sketches.find(s=>s.id===sk0.sketchId);const Pl=PLANES[sk.plane];
    const o=planeOrigin(sk.plane,sk.offset||0),toUV=(w)=>[w.clone().sub(o).dot(Pl.U),w.clone().sub(o).dot(Pl.V)];
    const a=pts[0],z=pts[pts.length-1];const chord=[z[0]-a[0],z[1]-a[1]],cl=Math.hypot(chord[0],chord[1]);if(cl<1e-6)throw new Error('リブの線の始点と終点が同じ');
    let dir;if(p.dir){dir=[+p.dir[0],+p.dir[1]];const l=Math.hypot(dir[0],dir[1]);if(l<1e-9)throw new Error('dir が0');dir=[dir[0]/l,dir[1]/l];}
    else{const cen=toUV(bb.getCenter(new THREE.Vector3())),nrm=[-chord[1]/cl,chord[0]/cl],mid=[(a[0]+z[0])/2,(a[1]+z[1])/2];const side=(cen[0]-mid[0])*nrm[0]+(cen[1]-mid[1])*nrm[1];dir=side>=0?nrm:[-nrm[0],-nrm[1]];
      // 線の中点から両側へ光線を飛ばし、体に当たる側を選ぶ（コーナーの補強は、線と角のあいだに体がある）。両方当たる/どちらも当たらない時は体の中心側
      {const rc=new THREE.Raycaster(),mw=o.clone().addScaledVector(Pl.U,mid[0]).addScaledVector(Pl.V,mid[1]);const hit=(d)=>{const w=Pl.U.clone().multiplyScalar(d[0]).addScaledVector(Pl.V,d[1]).normalize();rc.set(mw.clone().addScaledVector(w,0.05),w);rc.far=diag*2;const m=b.mesh;m.updateMatrixWorld(true);const mat=m.material,sd=mat&&mat.side;if(mat)mat.side=THREE.DoubleSide;const h=rc.intersectObject(m,false);if(mat)mat.side=sd;return h.length>0;};
        const hp=hit(nrm),hn=hit([-nrm[0],-nrm[1]]);if(hp&&!hn)dir=nrm;else if(hn&&!hp)dir=[-nrm[0],-nrm[1]];}}
    const far=pts.map(q=>[q[0]+dir[0]*reach,q[1]+dir[1]*reach]).reverse();
    sk.shapes=[{type:'poly',pts:pts.map(q=>[+q[0],+q[1]]).concat(far),closed:true}];rebuildSketchLines(sk);
    const v0=massProps(b).volume,n0=bodies.length,bi=idxOf(b);
    if(!runOp({type:'extrude',sketchId:sk.id,depth:t,both:true,mode:'new',label:'リブ'}))throw new Error('リブの板を作れない');
    const clipSk=frameSketch(new THREE.Vector3(bb.min.x,bb.min.y,bb.min.z),new THREE.Vector3(0,1,0),[{type:'rect',x:0,y:0,w:bb.max.z-bb.min.z,h:bb.max.x-bb.min.x}],'リブの範囲'); // 2026-12-18 第8波: 上向きの面の枠は u=+Z・v=+X（holeFrame）。前は X と Z を取り違え、箱が体の外（x の負側）にずれていた
    if(!runOp({type:'extrude',sketchId:clipSk.id,depth:bb.max.y-bb.min.y,mode:'new',label:'リブの範囲'}))throw new Error('リブの範囲を作れない');
    const rib=bodies[bodies.length-2],clip=bodies[bodies.length-1];
    if(!runOp({type:'bodyop',op:'intersect',bodyIdxs:[idxOf(rib),idxOf(clip)]}))throw new Error('リブが体の範囲に入らない（plane/offset と points を確かめる）');
    if(!runOp({type:'bodyop',op:'union',bodyIdxs:[idxOf(b),idxOf(rib)],rib:{thickness:t,points:pts,dir}}))throw new Error('リブを体に合体できない');
    const nb=lastBody(),v1=massProps(nb).volume;if(!(v1>v0+1e-6))throw new Error('リブが体に届かず、体積が増えない（線の位置と dir を確かめる）');
    if(typeof occtShapeCount==='function'&&occtShapeCount(nb.occtShape,OCCT.TopAbs_ShapeEnum.TopAbs_SOLID)!==1)throw new Error('リブが体につながらず、離れた塊になった（線を体の面に接するところまで引く）');
    return{body:nb.name,thickness:t,dir:dir.map(x=>round(x,4)),added_mm3:round(v1-v0,2),volume_mm3:round(v1,2)};}});
// ---- ウェブ・ドーム・コブ継ぎ（2026-12-18 第5波 W）------------------------------------------------------
// どれも既存の操作（押し出し・回転・体どうしの足し引き・移動）の組み合わせで作る。履歴に操作として積まれるので、保存→読み直し・数値の編集ができる。
function wFrame(origin,n,u,shapes,name){const sk=addSketchData('floor',0,shapes);sk.frame={origin:origin.toArray(),n:n.toArray(),u:u.toArray()};registerSketchFrame(sk);sk.name=name;return sk;}
function wBox(mn,mx,label){ // 軸に沿った直方体の道具（Y方向に両側押し出し。面の向きの約束に依らない）
  const c=mn.clone().add(mx).multiplyScalar(0.5),dx=mx.x-mn.x,dy=mx.y-mn.y,dz=mx.z-mn.z;
  const sk=wFrame(c,new THREE.Vector3(0,1,0),new THREE.Vector3(1,0,0),[{type:'rect',x:-dx/2,y:-dz/2,w:dx,h:dz}],label);
  if(!runOp({type:'extrude',sketchId:sk.id,depth:dy,both:true,mode:'new',label}))throw new Error('道具の箱を作れない');return lastBody();}
function wOp(op,a,b,extra){const before=new Set(bodies);if(!runOp(Object.assign({type:'bodyop',op,bodyIdxs:[idxOf(a),idxOf(b)]},extra||{})))throw new Error('体どうしの '+op+' ができない');
  const fresh=bodies.filter(x=>!before.has(x));return fresh.length?fresh[fresh.length-1]:(bodies.includes(a)?a:lastBody());} // 結果の体（作り直されても、他の体と取り違えない）
// ---- パイプ・パス上パターン・エンボス（2026-12-18 第6波 A）---------------------------------------------------
// パイプ=断面（円/角の輪っか）を折れ線＋曲げ円弧のパスに沿って掃引（既存の sweep 操作）。パス上パターン=体の複製(duplicate)＋回転(rotate)の操作列。
// エンボス=面の上の枠スケッチを押し出して足し/引き。どれも履歴に操作として積まれ、保存→読み直しで残る。
const PP_DEG=Math.PI/180;
function ppFindSketch(id){const sk=sketches.find(s=>s.id===id||s.name===id||String(s.id)===String(id));if(!sk)throw new Error('スケッチ「'+id+'」が無い。いまのスケッチ: '+sketches.map(s=>s.id).join(', '));return sk;}
// 点列を曲げ半径で丸める。pts は Vector3[]（closed のとき最後に最初の点を重ねない）。戻り: 密な折れ線 P、中心線の長さ L、曲げ数 bends
function ppFillet(pts,R,closed){
  let q=pts.map(v=>v.clone());
  if(closed){const n0=q.length;const mid=q[0].clone().add(q[1]).multiplyScalar(0.5);q=[mid,...q.slice(1),q[0].clone(),mid.clone()];if(n0<3)throw new Error('閉じたパスには3点以上が要る');}
  const n=q.length,info=[];
  for(let i=0;i<n;i++){
    if(i===0||i===n-1){info.push(null);continue;}
    const t1=q[i].clone().sub(q[i-1]),t2=q[i+1].clone().sub(q[i]);if(t1.length()<1e-9||t2.length()<1e-9)throw new Error('同じ位置の点が続いている');t1.normalize();t2.normalize();
    const th=Math.acos(Math.max(-1,Math.min(1,t1.dot(t2))));
    if(th<1e-3){info.push(null);continue;}
    if(th>Math.PI-0.02)throw new Error('パスが折り返している（ほぼ180°の角）。パイプにできない');
    info.push({th,d:R>0?R*Math.tan(th/2):0,t1,t2});
  }
  let straight=0,arcs=0,bends=0;const out=[],pieces=[];let cur=q[0].clone();
  for(let i=0;i<n-1;i++){const len=q[i].distanceTo(q[i+1]),ds=(info[i]?info[i].d:0)+(info[i+1]?info[i+1].d:0);
    if(ds>len+1e-6)throw new Error('曲げ半径が大きすぎる（'+(i+1)+'番目の線は長さ '+round(len,2)+' mm で、曲げに '+round(ds,2)+' mm 要る）。bendRadius を下げる');straight+=len-ds;}
  for(let i=0;i<n;i++){const f=info[i];
    if(!f){out.push(q[i].clone());continue;}
    bends++;
    if(!(f.d>0)){out.push(q[i].clone());continue;}
    const T1=q[i].clone().addScaledVector(f.t1,-f.d),T2=q[i].clone().addScaledVector(f.t2,f.d);
    const bis=f.t2.clone().sub(f.t1).normalize(),C=q[i].clone().addScaledVector(bis,R/Math.cos(f.th/2));
    const a=T1.clone().sub(C),b=T2.clone().sub(C),steps=Math.max(2,Math.ceil(f.th/(2*PP_DEG)));
    if(cur.distanceTo(T1)>1e-6)pieces.push({kind:'line',pts:[cur.clone(),T1.clone()]});
    pieces.push({kind:'arc',pts:[T1.clone(),C.clone().addScaledVector(a,Math.sin(f.th/2)/Math.sin(f.th)).addScaledVector(b,Math.sin(f.th/2)/Math.sin(f.th)),T2.clone()]});cur=T2.clone();
    for(let k=0;k<=steps;k++){const s=f.th*k/steps;out.push(C.clone().addScaledVector(a,Math.sin(f.th-s)/Math.sin(f.th)).addScaledVector(b,Math.sin(s)/Math.sin(f.th)));}
    arcs+=R*f.th;
  }
  let L=0;for(let i=0;i<out.length-1;i++)L+=out[i].distanceTo(out[i+1]);
  if(!pieces.length)pieces.push({kind:'line',pts:out.map(v=>v.clone())});else if(cur.distanceTo(q[n-1])>1e-6)pieces.push({kind:'line',pts:[cur.clone(),q[n-1].clone()]});
  return{pieces,P:out,L_dense:L,L:straight+arcs,bends,straight,arcLen:arcs};
}
// パス（スケッチ id/名前、または点列 [[x,y,z],...]）を、3Dの点列にする
function ppPath(p,bendR){
  const src=need(p,'path');let pts,closed=false,type='poly',sk=null;
  if(Array.isArray(src)){if(src.length<2)throw new Error('path の点は2つ以上');pts=src.map(a=>{if(!Array.isArray(a)||a.length<3)throw new Error('path の点は [x,y,z]');return vec(a);});type='points';}
  else{sk=ppFindSketch(src);let found=false;
    for(const s of sk.shapes){if(s.construction)continue;const o=shapeOutlineUV(s);if(!o||!o.pts||o.pts.length<2)continue;
      let uv=o.pts;if(s.type==='arc')uv=arcPts3(s.p1,s.p2,s.p3,96);
      pts=uv.map(c=>uvToWorld(sk.plane,sk.offset,c[0],c[1]));closed=!!o.loop;type=s.type;found=true;break;}
    if(!found)throw new Error('スケッチ「'+src+'」に線が無い');}
  if(p.close&&!closed&&type==='points'||(p.close&&type==='poly'))closed=true;
  if(closed&&pts.length>2&&pts[0].distanceTo(pts[pts.length-1])<1e-6)pts.pop();
  const sharp=(type==='points'||type==='poly');
  if(sharp){const r=num(bendR,0);if(!(r>=0))throw new Error('bendRadius は 0 以上');const f=ppFillet(pts,r,closed);
    return Object.assign(f,{closed,type,sk,src_pts:pts});}
  // 円弧・スプライン・円・長方形は点列のまま使う（曲げ半径は付けない）
  const P=pts.slice();if(closed)P.push(P[0].clone());let L=0;for(let i=0;i<P.length-1;i++)L+=P[i].distanceTo(P[i+1]);
  if(type==='circle'||type==='ellipse')throw new Error('円・楕円はパスにできない（半円の円弧2本に分けるか、点列で多角形にする）');
  const pieces=type==='arc'?[{kind:'arc',pts:[P[0].clone(),P[Math.floor(P.length/2)].clone(),P[P.length-1].clone()]}]:[{kind:type==='spline'?'spline':'line',pts:P.map(v=>v.clone())}];
  let arcC=null,arcN=null;if(type==='arc'&&P.length>=3){const A=P[0],M=P[Math.floor(P.length/2)],B=P[P.length-1],ab=M.clone().sub(A),ac=B.clone().sub(A);
    arcN=new THREE.Vector3().crossVectors(ab,ac).normalize();const e1=ab.clone().normalize(),e2=new THREE.Vector3().crossVectors(arcN,e1),bx=ab.length(),cx=ac.dot(e1),cy=ac.dot(e2);
    arcC=A.clone().addScaledVector(e1,bx/2).addScaledVector(e2,(cx*cx+cy*cy-cx*bx)/(2*cy));}
  return{arcC,arcN,pieces,P,L,L_dense:L,bends:type==='arc'?1:0,straight:type==='arc'?0:L,arcLen:type==='arc'?L:0,closed,type,sk,src_pts:pts};
}
function ppArcTan(a,m,b){ // 3点の円弧の、始点での接線（a→m の向きに進む）
  const ab=m.clone().sub(a),bc=b.clone().sub(m),n=new THREE.Vector3().crossVectors(ab,bc);if(n.length()<1e-12)return ab.normalize();
  const ac=b.clone().sub(a),e1=ab.clone().normalize(),e2=new THREE.Vector3().crossVectors(n.clone().normalize(),e1);
  const bx=ab.length(),cx=ac.dot(e1),cy=ac.dot(e2);const ux=bx/2,uy=(cx*cx+cy*cy-cx*bx)/(2*cy);
  const centre=a.clone().addScaledVector(e1,ux).addScaledVector(e2,uy);const r=a.clone().sub(centre);
  const t=new THREE.Vector3().crossVectors(n.clone().normalize(),r);t.normalize();if(t.dot(ab)<0)t.negate();return t;}
function ppFrame(P){ // 点列が通る平面（origin,u,n）。直線なら n は適当、平面でなければ planar=false
  const o=P[0],u=new THREE.Vector3();for(const q of P){const d=q.clone().sub(o);if(d.length()>1e-6){u.copy(d).normalize();break;}}
  const nn=new THREE.Vector3();for(let i=1;i<P.length-1;i++)nn.add(P[i].clone().sub(o).cross(P[i+1].clone().sub(o)));
  let linear=false;if(nn.length()<1e-6*Math.max(1,P.length)){linear=true;const f=holeFrame(o,u);nn.copy(new THREE.Vector3().crossVectors(u,new THREE.Vector3().fromArray(f.u)));if(nn.length()<1e-9)nn.set(0,1,0);}
  nn.normalize();let planar=true;for(const q of P)if(Math.abs(q.clone().sub(o).dot(nn))>1e-3+1e-5*q.distanceTo(o))planar=false;
  const v=new THREE.Vector3().crossVectors(nn,u).normalize();return{origin:o.clone(),u,n:nn,v,planar,linear};
}
function ppCum(P){const c=[0];for(let i=1;i<P.length;i++)c.push(c[i-1]+P[i].distanceTo(P[i-1]));return c;}
function ppAt(P,cum,s){const L=cum[cum.length-1];s=Math.max(0,Math.min(L,s));let i=1;while(i<cum.length-1&&cum[i]<s)i++;const seg=cum[i]-cum[i-1]||1,f=(s-cum[i-1])/seg;
  return{p:P[i-1].clone().lerp(P[i],f),t:P[i].clone().sub(P[i-1]).normalize()};}
// ---- 第7波 B: パイプの3次元パス（曲げ平面ごとの回転体＋直線の押し出し。断面は平行移動で送り、ねじれを出さない）
function pp3dInfo(path,R){ // 開いた折れ線の配管情報: 各曲げ{角度,曲げ平面の法線,接点,接線長}・直線長・曲げ間のねじれ角・全長
  if(path.closed)throw new Error('3次元のパスは開いたパスだけ（閉じたパスは1つの平面の中に置く）');
  if(!(path.type==='points'||path.type==='poly'))throw new Error('3次元のパスは点列か折れ線のスケッチだけ（円弧・スプラインは1つの平面の中で使う）');
  const q=path.src_pts.map(v=>v.clone()),cum=ppCum(q),bends=[];
  for(let i=1;i<q.length-1;i++){
    const t1=q[i].clone().sub(q[i-1]),t2=q[i+1].clone().sub(q[i]);if(t1.length()<1e-9||t2.length()<1e-9)throw new Error('同じ位置の点が続いている');
    t1.normalize();t2.normalize();const th=Math.acos(Math.max(-1,Math.min(1,t1.dot(t2))));if(th<1e-3)continue;
    if(th>Math.PI-0.02)throw new Error('パスが折り返している（ほぼ180°の角）。パイプにできない');
    const d=R>0?R*Math.tan(th/2):0,K=new THREE.Vector3().crossVectors(t1,t2).normalize();
    bends.push({i,th,d,t1,t2,K,vertex:q[i].clone(),T1:q[i].clone().addScaledVector(t1,-d),T2:q[i].clone().addScaledVector(t2,d),C:R>0?q[i].clone().addScaledVector(t2.clone().sub(t1).normalize(),R/Math.cos(th/2)):null});}
  const keys=[{i:0,d:0},...bends.map(b=>({i:b.i,d:b.d})),{i:q.length-1,d:0}],straights=[];
  for(let k=0;k<keys.length-1;k++){const len=cum[keys[k+1].i]-cum[keys[k].i]-keys[k].d-keys[k+1].d;
    if(len<-1e-6)throw new Error('直線が足りない: 曲げ'+k+'と曲げ'+(k+1)+'のあいだの直線 '+round(cum[keys[k+1].i]-cum[keys[k].i],2)+' mm に、接線長（R·tan(θ/2)）の合計 '+round(keys[k].d+keys[k+1].d,2)+' mm が要る。曲げ半径を下げるか点を離す');
    straights.push(Math.max(0,len));}
  const twists=[];for(let k=0;k<bends.length-1;k++){const a=bends[k].K,b=bends[k+1].K,t=bends[k].t2;
    twists.push(Math.atan2(new THREE.Vector3().crossVectors(a,b).dot(t),a.dot(b))/PP_DEG);}
  let arcLen=0,stLen=0;for(const b of bends)arcLen+=R*b.th;for(const s of straights)stLen+=s;
  const rows=[];for(let k=0;k<=bends.length;k++)rows.push({no:k+1,straight_mm:round(straights[k],3),rotation_deg:k===0||k>bends.length?0:round(twists[k-1],3),rotation_deg360:k===0?0:round(((twists[k-1]%360)+360)%360,3),bend_deg:k<bends.length?round(bends[k].th/PP_DEG,3):null});
  const csv=['No,直線長mm,回転角deg,曲げ角deg',...rows.map(r=>[r.no,r.straight_mm,r.rotation_deg,r.bend_deg===null?'':r.bend_deg].join(','))].join('\n');
  return{bends,straights,twists,length:stLen+arcLen,straight_total:stLen,arc_total:arcLen,rows,csv,
    bends_out:bends.map((b,k)=>({index:k+1,angle_deg:round(b.th/PP_DEG,3),plane_normal:b.K.toArray().map(x=>round(x,4)),tangent_points:[b.T1.toArray().map(x=>round(x,3)),b.T2.toArray().map(x=>round(x,3))],corner:b.vertex.toArray().map(x=>round(x,3)),tangent_length_mm:round(b.d,3),arc_length_mm:round(R*b.th,3)}))};
}
function ppSegDist(p1,q1,p2,q2){ // 2線分の最短距離
  const d1=q1.clone().sub(p1),d2=q2.clone().sub(p2),r=p1.clone().sub(p2),a=d1.dot(d1),e=d2.dot(d2),f=d2.dot(r);let s,t;
  if(a<1e-12&&e<1e-12)return p1.distanceTo(p2);
  if(a<1e-12){s=0;t=Math.max(0,Math.min(1,f/e));}else{const c=d1.dot(r);
    if(e<1e-12){t=0;s=Math.max(0,Math.min(1,-c/a));}else{const b=d1.dot(d2),den=a*e-b*b;s=den>1e-12?Math.max(0,Math.min(1,(b*f-c*e)/den)):0;t=(b*s+f)/e;
      if(t<0){t=0;s=Math.max(0,Math.min(1,-c/a));}else if(t>1){t=1;s=Math.max(0,Math.min(1,(b-c)/a));}}}
  return p1.clone().addScaledVector(d1,s).distanceTo(p2.clone().addScaledVector(d2,t));}
function ppSelfCheck(P,Dmax,R){ // 中心線どうしの近さ。管の太さ Dmax より近い（弧長で離れた）組を数える
  const cum=ppCum(P),sep=Math.max(2.5*Dmax,Math.PI*R),pairs=[];let minD=Infinity;
  for(let i=0;i<P.length-1;i++)for(let j=i+1;j<P.length-1;j++){if(cum[j]-cum[i+1]<sep)continue;
    const d=ppSegDist(P[i],P[i+1],P[j],P[j+1]);if(d<minD)minD=d;if(d<Dmax-1e-6&&pairs.length<20)pairs.push({s_a_mm:round(cum[i],1),s_b_mm:round(cum[j],1),distance_mm:round(d,2)});}
  return{count:pairs.length,min_clearance_mm:minD===Infinity?null:round(minD-Dmax,3),min_center_distance_mm:minD===Infinity?null:round(minD,3),pairs};}
function ppConvexChain(P,far){ // 凸多角形の輪郭を、上端から下端まで、軸から遠い側（far）か近い側の鎖にして返す
  const n=P.length,ymax=Math.max(...P.map(q=>q[1])),ymin=Math.min(...P.map(q=>q[1])),e=1e-9;
  const pick=(y,wantMax)=>{let b=-1;for(let i=0;i<n;i++)if(Math.abs(P[i][1]-y)<=e&&(b<0||(wantMax?P[i][0]>P[b][0]:P[i][0]<P[b][0])))b=i;return b;};
  const a=pick(ymax,far),z=pick(ymin,far);
  const walk=(dir)=>{const o=[];let i=a;for(let k=0;k<=n;k++){o.push(P[i]);if(i===z)break;i=(i+dir+n)%n;}return o;};
  const w1=walk(1),w2=walk(-1),m=(w)=>w.reduce((s,q)=>s+q[0],0)/w.length;
  return (far?m(w1)>=m(w2):m(w1)<=m(w2))?w1:w2;}
function pp3dPipe(p,path,o){
  const R=num(p.bendRadius,0);if(!(R>0))throw new Error('3次元のパス（点が1つの平面に載っていない）には bendRadius>0 が要る（3次元の留め継ぎ=曲げ半径0は未対応。曲げ半径を入れるか、点を1つの平面に置く）');
  const info=pp3dInfo(path,R),{round_,od,W,H,wall,ends}=o;
  const Dmax=round_?od:Math.max(W,H),ratio=num(p.minBendRatio,1.5),warnings=[];
  const NS=Math.max(16,Math.floor(num(p.seg,64)/4)*4);
  const ring=(r)=>{const a=[];for(let k=0;k<NS;k++){const t=2*Math.PI*k/NS;a.push([r*Math.cos(t),r*Math.sin(t)]);}return a;};
  const rectP=(hx,hy)=>[[hx,hy],[-hx,hy],[-hx,-hy],[hx,-hy]];
  const outerP=round_?ring(od/2):rectP(H/2,W/2),innerP=round_?ring(od/2-wall):rectP(H/2-wall,W/2-wall);
  const rmax=Math.max(...outerP.map(q=>Math.hypot(q[0],q[1])));
  if(info.bends.length&&R<=rmax+1e-6)throw new Error('曲げ半径が管の外半径（'+round(rmax,2)+' mm）以下で、管の内側がつぶれる');
  if(info.bends.length&&R<ratio*Dmax-1e-9)warnings.push('曲げ半径 '+R+' mm は管の外径（'+Dmax+' mm）の '+ratio+' 倍（'+round(ratio*Dmax,2)+' mm）より小さい。実際の曲げ機では潰れ・しわが出やすい（minBendRatio で目安を変えられる）');
  const sc=ppSelfCheck(path.P,Dmax,R);if(sc.count)warnings.push('管どうしが自分に当たる所が '+sc.count+' か所ある（中心線の最短距離 '+sc.min_center_distance_mm+' mm < 外径 '+Dmax+' mm）');
  const t=path.src_pts[1].clone().sub(path.src_pts[0]).normalize();
  const t0=t.clone();let X=info.bends.length?info.bends[0].t2.clone().addScaledVector(t,-info.bends[0].t2.dot(t)).normalize():new THREE.Vector3(0,1,0).cross(t).normalize();
  const X0=X.clone();let body=null;
  const orth=(tt)=>{X.addScaledVector(tt,-X.dot(tt)).normalize();return new THREE.Vector3().crossVectors(tt,X);};
  for(const pc of path.pieces){const pp=pc.pts;
    if(pc.kind==='line'){const d=pp[1].clone().sub(pp[0]),len=d.length();if(len<1e-6)continue;d.normalize();t.copy(d);const Y=orth(t);void Y;
      const sk=wFrame(pp[0],t,X,[{type:'poly',pts:outerP,closed:true},{type:'poly',pts:innerP,closed:true}],'パイプの直線部');
      if(!runOp({type:'extrude',sketchId:sk.id,depth:len,mode:'new',label:'パイプの直線部'}))throw new Error('パイプの直線部を押し出せない');
      const nb=lastBody();body=body?wOp('union',body,nb):nb;continue;}
    const A=pp[0],M=pp[1],B=pp[2],ta=ppArcTan(A,M,B);
    const ab=M.clone().sub(A),ac=B.clone().sub(A),nn=new THREE.Vector3().crossVectors(ab,ac).normalize(),e1=ab.clone().normalize(),e2=new THREE.Vector3().crossVectors(nn,e1);
    const bx=ab.length(),cx=ac.dot(e1),cy=ac.dot(e2),uy=(cx*cx+cy*cy-cx*bx)/(2*cy),Cc=A.clone().addScaledVector(e1,bx/2).addScaledVector(e2,uy),R_=A.distanceTo(Cc);
    const U=A.clone().sub(Cc).normalize(),K=new THREE.Vector3().crossVectors(U,ta).normalize();
    t.copy(ta);const Y=orth(t);
    const ua=A.clone().sub(Cc),ub=B.clone().sub(Cc);let th=Math.atan2(new THREE.Vector3().crossVectors(ua,ub).dot(K),ua.dot(ub));if(th<=0)th+=2*Math.PI;
    const prof=(P)=>P.map(q=>{const w=X.clone().multiplyScalar(q[0]).addScaledVector(Y,q[1]);return[R_+w.dot(U),w.dot(K)];});
    const nF=-t.clone().x,tn=t.clone().negate();void nF;
    const rev=(P2,far)=>{const c=ppConvexChain(P2,far);const sk=wFrame(Cc,tn,U,[{type:'poly',pts:[[0,c[0][1]],...c,[0,c[c.length-1][1]]],closed:false}],'パイプの曲げ');
      if(!runOp({type:'revolve',sketchId:sk.id,deg:th/PP_DEG,label:'パイプの曲げの道具'}))throw new Error('パイプの曲げを回転体で作れない');return lastBody();};
    const solid=(P2)=>wOp('subtract',rev(P2,true),rev(P2,false)); // 軸側の鎖までの回転体を、遠い側の鎖までの回転体から引く（回転体は軸から輪郭までの領域だけ作れるため）
    const dOut=solid(prof(outerP)),dIn=solid(prof(innerP));
    const nb0=wOp('subtract',dOut,dIn);body=body?wOp('union',body,nb0):nb0;
    const qq=new THREE.Quaternion().setFromAxisAngle(K,th);X.applyQuaternion(qq);t.applyQuaternion(qq);}
  const tEnd=path.src_pts[path.src_pts.length-1].clone().sub(path.src_pts[path.src_pts.length-2]).normalize();
  const Yend=orth(tEnd);void Yend;
  const area=round_?Math.PI*((od/2)**2-(od/2-wall)**2):W*H-(W-2*wall)*(H-2*wall);
  const capEnd=(pt,tt,XX,name)=>{const c=pt.clone().addScaledVector(tt,wall/2);const sk=wFrame(c,tt,XX,[{type:'poly',pts:outerP,closed:true}],name);
    if(!runOp({type:'extrude',sketchId:sk.id,depth:wall,both:true,mode:'new',label:name}))throw new Error('端の板を作れない');return lastBody();};
  let caps=0;
  if(ends==='cap'||ends==='start'){body=wOp('union',body,capEnd(path.P[0],t0.clone().negate(),X0,'パイプの端の板'));caps++;}
  if(ends==='cap'||ends==='end'){body=wOp('union',body,capEnd(path.P[path.P.length-1],tEnd,X.clone(),'パイプの端の板'));caps++;}
  body=bodies.includes(body)?body:lastBody();
  const v=massProps(body).volume;if(!(v>1e-6))throw new Error('パイプの体積が0');
  return{body:body.name,spatial:true,length_mm:round(info.length,3),cut_length_mm:round(info.length,3),straight_total_mm:round(info.straight_total,3),arc_total_mm:round(info.arc_total,3),volume_mm3:round(v,2),section_area_mm2:round(area,3),outerDia:od,inner_dia:round_?round(od-2*wall,3):null,w:W,h:H,wall,bends:info.bends.length,bendRadius:R,closed:false,caps,ends,
    bends_info:info.bends_out,straights_mm:info.straights.map(x=>round(x,3)),twists_deg:info.twists.map(x=>round(x,3)),bend_table:{csv:info.csv,rows:info.rows},warnings,self_interference:sc,
    end_frame:{tangent:tEnd.toArray().map(x=>round(x,5)),x_axis:X.toArray().map(x=>round(x,5)),start_x_axis:X0.toArray().map(x=>round(x,5))},bodies:undefined};}
reg({id:'feature.pipe',group:'feature',summary:'パイプ（中空の管）。path（スケッチの開いた線、または点列 [[x,y,z],...]。1つの平面の中にあること）に沿って、丸（outerDia・wall）か角（w・h・wall）の輪っかを掃引して新しい体にする。bendRadius>0 で折れ線の角を曲げ円弧にし、0 は留めの継ぎ。close:true で閉じたパス。ends: open（開放）|cap（両端を板でふさぐ。板厚は wall）|start|end。w は曲げの面に垂直な幅、h は曲げの面の中の高さ。結果に中心線の長さ・体積・内外径・曲げの数を返す',
  params:{path:'スケッチidまたは点列[[x,y,z],..]',outerDia:'丸パイプの外径 mm',w:'角パイプの幅 mm',h:'角パイプの高さ mm',wall:'肉厚 mm',bendRadius:'曲げ半径 mm(既定 0=留め)',close:'bool 閉じたパス',ends:'open|cap|start|end(既定 open)'},
  example:{path:[[0,0,0],[100,0,0],[100,100,0]],outerDia:20,wall:2,bendRadius:30},
  run(p){if(!OCCT)throw new Error('パイプは B-rep（OCCT）のときだけ使える');
    const round_=p.outerDia!==undefined,wall=num(p.wall,NaN);if(!(wall>0))throw new Error('wall（肉厚）は正の数');
    let od=null,W=null,H=null;
    if(round_){od=num(p.outerDia,NaN);if(!(od>0)||!(wall<od/2))throw new Error('outerDia は正の数で、肉厚は外半径より小さく');}
    else{W=num(p.w,NaN);H=num(p.h,NaN);if(!(W>0&&H>0))throw new Error('丸なら outerDia、角なら w と h が要る');if(!(wall<Math.min(W,H)/2))throw new Error('肉厚は w,h の半分より小さく');}
    const ends=p.ends||'open';if(!['open','cap','start','end'].includes(ends))throw new Error('ends は open/cap/start/end');
    const path=ppPath(p,p.bendRadius);const F=ppFrame(path.P);if(!F.planar||p.spatial){const n0s=bodies.length;const r3=pp3dPipe(p,path,{round_,od,W,H,wall,ends});r3.bodies=bodies.length-n0s;return r3;} // 第7波 B: 平面に載らないパスは3次元の配管（p.spatial:true なら平面でも同じ方式）
    if(path.L<=0)throw new Error('パスの長さが0');
    const uv=path.P.map(q=>{const d=q.clone().sub(F.origin);return[d.dot(F.u),d.dot(F.v)];});
    const toUV=q=>{const d=q.clone().sub(F.origin);return[d.dot(F.u),d.dot(F.v)];};
    const t0=path.P[1].clone().sub(path.P[0]).normalize(),t1=path.P[path.P.length-1].clone().sub(path.P[path.P.length-2]).normalize();
    const n0=bodies.length;let body=null;
    // 断面の点（x=曲げの面の中、y=曲げの面に垂直）。円は 128 角形（4の倍数: 上下に頂点が来る）
    const NS=Math.max(16,Math.floor(num(p.seg,path.pieces.some(c=>c.kind!=='line')?64:128)/4)*4); // 曲げがあると 64 角形（128 だと回転体の足し引きが約3倍遅い。体積は真円より約0.16%小さい）
    const ring=(r)=>{const o=[];for(let k=0;k<NS;k++){const a=2*Math.PI*k/NS;o.push([r*Math.cos(a),r*Math.sin(a)]);}return o;};
    const rectP=(hx,hy)=>[[hx,hy],[-hx,hy],[-hx,-hy],[hx,-hy]];
    const outerP=round_?ring(od/2):rectP(H/2,W/2),innerP=round_?ring(od/2-wall):rectP(H/2-wall,W/2-wall);
    // 右半分（x>=0）・左半分の鎖を上から下へ
    const chain=(P,right)=>{const top=Math.max(...P.map(q=>q[1])),bot=Math.min(...P.map(q=>q[1]));
      const pts=P.filter(q=>right?q[0]>=-1e-9:q[0]<=1e-9).slice();
      const ang=q=>{let a=Math.atan2(q[1],q[0]);return a;};
      pts.sort((A,B)=>right?ang(B)-ang(A):((ang(A)+2*Math.PI)%(2*Math.PI))-((ang(B)+2*Math.PI)%(2*Math.PI)));
      return{pts,top,bot};};
    const sideOf=(t)=>new THREE.Vector3().crossVectors(t,F.n).normalize(); // 直線部の x 軸（曲げの面の中で t に垂直）
    for(const pc of path.pieces){
      const pp=pc.pts;
      if(pc.kind==='line'&&pp.length>2){ // 留めの継ぎ（曲げ半径0）の折れ線: 角を突き合わせる掃引
        const t=pp[1].clone().sub(pp[0]).normalize(),psk=wFrame(F.origin,F.n,F.u,[{type:'poly',pts:pp.map(toUV),closed:false}],'パイプのパス');
        const prof=wFrame(pp[0],t,sideOf(t),[{type:'poly',pts:outerP,closed:true},{type:'poly',pts:innerP,closed:true}],'パイプの断面');
        if(!runOp({type:'sweep',profileId:prof.id,pathId:psk.id,smooth:false,label:'パイプ'}))throw new Error('パイプを掃引できない（パスが自分と交差している？）');
        const nb=lastBody();body=body?wOp('union',body,nb):nb;continue;}
      if(pc.kind==='line'){
        for(let i=0;i<pp.length-1;i++){const t=pp[i+1].clone().sub(pp[i]),len=t.length();if(len<1e-6)continue;t.normalize();
          const X=sideOf(t);const sk=wFrame(pp[i],t,X,[{type:'poly',pts:outerP,closed:true},{type:'poly',pts:innerP,closed:true}],'パイプの直線部');
          if(!runOp({type:'extrude',sketchId:sk.id,depth:len,mode:'new',label:'パイプの直線部'}))throw new Error('パイプの直線部を押し出せない');
          const nb=lastBody();body=body?wOp('union',body,nb):nb;}
        continue;}
      if(pc.kind!=='arc')throw new Error('パイプのパスは折れ線・円弧だけ（スプラインは未対応）');
      // 円弧: 中心 C・半径 R・角度 th を求め、断面を回転体で回す
      const A=pp[0],M=pp[1],B=pp[2];const t0a=ppArcTan(A,M,B);
      const ab=M.clone().sub(A),ac=B.clone().sub(A),nn=new THREE.Vector3().crossVectors(ab,ac).normalize(),e1=ab.clone().normalize(),e2=new THREE.Vector3().crossVectors(nn,e1);
      const bx=ab.length(),cx=ac.dot(e1),cy=ac.dot(e2),uy=(cx*cx+cy*cy-cx*bx)/(2*cy);const Cc=A.clone().addScaledVector(e1,bx/2).addScaledVector(e2,uy),R=A.distanceTo(Cc);
      const U=A.clone().sub(Cc).normalize(),Va=new THREE.Vector3().crossVectors(U,t0a).normalize(),N=new THREE.Vector3().crossVectors(U,Va).normalize();
      const ua=A.clone().sub(Cc),ub=B.clone().sub(Cc);let th=Math.atan2(new THREE.Vector3().crossVectors(ua,ub).dot(Va),ua.dot(ub));if(th<=0)th+=2*Math.PI;
      if(R<=Math.max(...outerP.map(q=>Math.abs(q[0])))+1e-6)throw new Error('曲げ半径が管の半分の太さ以下で、管が自分と重なる');
      // 断面の x（曲げの面の中）= 半径方向、y（垂直）= Va 方向。x の符号は 128角形/長方形が左右対称なので向きに依らない
      const rev=(P,right)=>{const c=chain(P,right);const prof=[[0,c.top],...c.pts.map(q=>[R+q[0],q[1]]),[0,c.bot]];
        const sk=wFrame(Cc,N,U,[{type:'poly',pts:prof,closed:false}],'パイプの曲げ');
        if(!runOp({type:'revolve',sketchId:sk.id,deg:th/PP_DEG,label:'パイプの曲げの道具'}))throw new Error('パイプの曲げを回転体で作れない');return lastBody();};
      let dOut=wOp('subtract',rev(outerP,true),rev(outerP,false));const dIn=wOp('subtract',rev(innerP,true),rev(innerP,false));
      const nb=wOp('subtract',dOut,dIn);body=body?wOp('union',body,nb):nb;
    }
    const area=round_?Math.PI*((od/2)**2-(od/2-wall)**2):W*H-(W-2*wall)*(H-2*wall);
    const capEnd=(pt,t,name)=>{const c=pt.clone().addScaledVector(t,wall/2);/* t は外向き。板は管の端の外側に足す */const sk=wFrame(c,t,sideOf(t),[{type:'poly',pts:outerP,closed:true}],name);
      if(!runOp({type:'extrude',sketchId:sk.id,depth:wall,both:true,mode:'new',label:name}))throw new Error('端の板を作れない');return lastBody();};
    let caps=0;
    if(!path.closed){
      if(ends==='cap'||ends==='start'){const c=capEnd(path.P[0],t0.clone().negate(),'パイプの端の板');body=wOp('union',body,c);caps++;}
      if(ends==='cap'||ends==='end'){const c=capEnd(path.P[path.P.length-1],t1,'パイプの端の板');body=wOp('union',body,c);caps++;}
    }
    body=bodies.includes(body)?body:lastBody();
    const v=massProps(body).volume;if(!(v>1e-6))throw new Error('パイプの体積が0');
    return{body:body.name,length_mm:round(path.L,3),volume_mm3:round(v,2),section_area_mm2:round(area,3),outerDia:od,inner_dia:round_?round(od-2*wall,3):null,w:W,h:H,wall,bends:path.bends,bendRadius:num(p.bendRadius,0),closed:path.closed,caps,ends:path.closed?'open':ends,bodies:bodies.length-n0};}});
reg({id:'feature.pipe_bendtable',group:'feature',readonly:true,summary:'配管のベンダー表（パイプ曲げ機への指示）。path（点列 [[x,y,z],...]。3次元でもよい）と bendRadius から、直線長・回転角（連続する曲げ平面のあいだのねじれ。曲げ機で管を回す角度）・曲げ角の表を、CSV文字列と行のJSONで返す。曲げごとの接点・接線長・曲げ平面の法線、パイプの切り出し長（直線部の合計＋曲げの弧長（中心線））も返す。図形は作らない',
  params:{path:'点列[[x,y,z],..]またはスケッチid',bendRadius:'曲げ半径 mm'},
  example:{path:[[0,0,0],[100,0,0],[100,100,0],[100,100,100]],bendRadius:30},
  run(p){const R=num(p.bendRadius,NaN);if(!(R>0))throw new Error('bendRadius は正の数');const path=ppPath(p,R);const info=pp3dInfo(path,R);
    return{bends:info.bends_out,straights_mm:info.straights.map(x=>round(x,3)),twists_deg:info.twists.map(x=>round(x,3)),cut_length_mm:round(info.length,3),straight_total_mm:round(info.straight_total,3),arc_total_mm:round(info.arc_total,3),rows:info.rows,csv:info.csv};}});
reg({id:'pattern.path',group:'transform',summary:'体をパス（スケッチの開いた線、または点列。平面内）に沿って、弧長で等間隔に並べて複製する。count（個数。元の体を含む）または spacing（間隔 mm）。start/end はパス上の範囲（始点からの長さ mm。省略=全長）。align:true で各コピーをパスの接線の向きにそろえる（元の体がある位置・向きを基準に回す）。元の体はパスの start の位置にある前提で、各コピーは元の体との相対位置を保つ。fuse:true で全部を1つに合体',
  params:{body:'体',path:'スケッチidまたは点列',count:'個数(元を含む)',spacing:'間隔 mm',align:'bool',start:'パス上の開始位置 mm',end:'パス上の終了位置 mm',fuse:'bool',bendRadius:'点列の折れ線を丸める半径 mm'},
  example:{body:0,path:[[0,0,0],[200,0,0]],count:5,align:true},
  run(p){const b=bodyOf(p.body);const path=ppPath(p,p.bendRadius),P=path.P,cum=ppCum(P),L=cum[cum.length-1];
    const s0=num(p.start,0);let s1=p.end!==undefined?num(p.end,L):L;if(!(s0>=0&&s1<=L+1e-6&&s1>s0))throw new Error('start/end はパスの長さ（'+round(L,2)+' mm）の中で start<end');
    let n;if(p.count!==undefined){n=Math.floor(num(p.count,NaN));if(!(n>=2&&n<=500))throw new Error('count は 2〜500');}
    else if(p.spacing!==undefined){const sp=num(p.spacing,NaN);if(!(sp>0))throw new Error('spacing は正の数');n=Math.floor((s1-s0)/sp+1e-9)+1;if(n<2)throw new Error('間隔が長すぎて2個も置けない');if(n>500)throw new Error('個数が500を超える');}
    else throw new Error('count か spacing が要る');
    const wrap=path.closed&&p.end===undefined;const step=wrap?(s1-s0)/n:(s1-s0)/(n-1),align=!!p.align;
    const F=ppFrame(P);if(align&&!F.planar)throw new Error('向きをそろえるには、パスが1つの平面の中にある必要がある（align:false なら位置だけ並べられる）');
    const at=(s)=>{const a=ppAt(P,cum,s);if(path.arcC){const t=new THREE.Vector3().crossVectors(path.arcN,a.p.clone().sub(path.arcC)).normalize();if(t.dot(a.t)<0)t.negate();a.t=t;}return a;}; // 円弧は接線を円の式で（折れ線の向きだと最大0.5°ずれる）
    const at0=at(s0),pos=[{index:0,s_mm:round(s0,3),point:at0.p.toArray().map(x=>round(x,3)),tangent:at0.t.toArray().map(x=>round(x,4)),angle_deg:0}];
    const made=[b];const bi=idxOf(b);
    for(let i=1;i<n;i++){const s=s0+step*i,a=at(s),d=a.p.clone().sub(at0.p);
      if(!runOp({type:'duplicate',bodyIdxs:[bi],dx:d.x,dy:d.y,dz:d.z}))throw new Error('複製できない');const nb=lastBody();let ang=0;
      if(align&&!F.linear){ang=Math.atan2(new THREE.Vector3().crossVectors(at0.t,a.t).dot(F.n),at0.t.dot(a.t))/PP_DEG;
        if(Math.abs(ang)>1e-6&&!runOp({type:'rotate',bodyIdxs:[idxOf(nb)],axis:F.n.toArray(),deg:ang,pivot:a.p.toArray()}))throw new Error('向きを回せない');}
      made.push(nb);pos.push({index:i,s_mm:round(s,3),point:a.p.toArray().map(x=>round(x,3)),tangent:a.t.toArray().map(x=>round(x,4)),angle_deg:round(ang,3)});}
    let vol=0;for(const m of made){try{vol+=massProps(m).volume;}catch(_){}}
    let fused=false,count=made.length;
    if(p.fuse){let cur=made[0];for(let i=1;i<made.length;i++)cur=wOp('union',cur,made[i]);fused=true;count=1;vol=massProps(cur).volume;}
    return{count:made.length,bodies:count,fused,spacing_mm:round(step,4),path_length_mm:round(L,3),positions:pos,total_volume_mm3:round(vol,2)};}});
// ---- エンボス: 単純なマス目の文字（5×7。A-Z 0-9 - . 空白）。マスの外周をたどって閉じた輪郭にする
const PP_FONT={A:'.###.|#...#|#...#|#####|#...#|#...#|#...#',B:'####.|#...#|#...#|####.|#...#|#...#|####.',C:'.###.|#...#|#....|#....|#....|#...#|.###.',D:'####.|#...#|#...#|#...#|#...#|#...#|####.',
 E:'#####|#....|#....|####.|#....|#....|#####',F:'#####|#....|#....|####.|#....|#....|#....',G:'.###.|#...#|#....|#.###|#...#|#...#|.###.',H:'#...#|#...#|#...#|#####|#...#|#...#|#...#',
 I:'#####|..#..|..#..|..#..|..#..|..#..|#####',J:'..###|...#.|...#.|...#.|...#.|#..#.|.##..',K:'#...#|#..#.|#.#..|##...|#.#..|#..#.|#...#',L:'#....|#....|#....|#....|#....|#....|#####',
 M:'#...#|##.##|#.#.#|#.#.#|#...#|#...#|#...#',N:'#...#|##..#|#.#.#|#..##|#...#|#...#|#...#',O:'.###.|#...#|#...#|#...#|#...#|#...#|.###.',P:'####.|#...#|#...#|####.|#....|#....|#....',
 Q:'.###.|#...#|#...#|#...#|#.#.#|#..#.|.##.#',R:'####.|#...#|#...#|####.|#.#..|#..#.|#...#',S:'.####|#....|#....|.###.|....#|....#|####.',T:'#####|..#..|..#..|..#..|..#..|..#..|..#..',
 U:'#...#|#...#|#...#|#...#|#...#|#...#|.###.',V:'#...#|#...#|#...#|#...#|#...#|.#.#.|..#..',W:'#...#|#...#|#...#|#.#.#|#.#.#|##.##|#...#',X:'#...#|.#.#.|..#..|..#..|..#..|.#.#.|#...#',
 Y:'#...#|#...#|.#.#.|..#..|..#..|..#..|..#..',Z:'#####|....#|...#.|..#..|.#...|#....|#####',
 0:'.###.|#...#|#..##|#.#.#|##..#|#...#|.###.',1:'..#..|.##..|..#..|..#..|..#..|..#..|.###.',2:'.###.|#...#|....#|...#.|..#..|.#...|#####',3:'####.|....#|....#|.###.|....#|....#|####.',
 4:'...#.|..##.|.#.#.|#..#.|#####|...#.|...#.',5:'#####|#....|####.|....#|....#|#...#|.###.',6:'.###.|#....|#....|####.|#...#|#...#|.###.',7:'#####|....#|...#.|..#..|.#...|.#...|.#...',
 8:'.###.|#...#|#...#|.###.|#...#|#...#|.###.',9:'.###.|#...#|#...#|.####|....#|....#|.###.','-':'.....|.....|.....|.###.|.....|.....|.....','.':'.....|.....|.....|.....|.....|.....|..#..',' ':'.....|.....|.....|.....|.....|.....|.....'};
// 文字列 → 閉じた輪郭（セル単位。x 右、y 上。左下が原点）の配列 と セル数での幅・高さ
function ppTextLoops(text,spacing){
  const cells=new Set();let x0=0;const adv=6+(spacing||0);const chars=String(text).toUpperCase();
  for(const ch of chars){const g=PP_FONT[ch];if(!g)throw new Error('文字「'+ch+'」は使えない（A-Z 0-9 - . と空白）');const rows=g.split('|');
    rows.forEach((r,ry)=>{for(let cx=0;cx<5;cx++)if(r[cx]==='#')cells.add((x0+cx)+','+(6-ry));});x0+=adv;}
  if(!cells.size)throw new Error('文字が空');
  const has=(x,y)=>cells.has(x+','+y);
  for(let it=0;it<8;it++){let add=0;for(const k of[...cells]){const[x,y]=k.split(',').map(Number);
    for(const dx of[-1,1])if(has(x+dx,y+1)&&!has(x+dx,y)&&!has(x,y+1)){cells.add((x+dx)+','+y);add++;}}
    if(!add)break;}
  const edges=new Map();const key=(x,y)=>x+','+y;
  for(const k of cells){const[x,y]=k.split(',').map(Number);
    if(!has(x,y-1))edges.set(key(x,y),[x+1,y]);
    if(!has(x+1,y))edges.set(key(x+1,y),[x+1,y+1]);
    if(!has(x,y+1))edges.set(key(x+1,y+1),[x,y+1]);
    if(!has(x-1,y))edges.set(key(x,y+1),[x,y]);}
  const loops=[];const used=new Set();
  for(const[k,_] of edges){if(used.has(k))continue;const pts=[];let cur=k;
    while(!used.has(cur)){used.add(cur);const[x,y]=cur.split(',').map(Number);pts.push([x,y]);const nx=edges.get(cur);if(!nx)break;cur=key(nx[0],nx[1]);}
    const m=[];for(let i=0;i<pts.length;i++){const a=pts[(i+pts.length-1)%pts.length],b=pts[i],c=pts[(i+1)%pts.length];if((b[0]-a[0])*(c[1]-b[1])-(b[1]-a[1])*(c[0]-b[0])!==0)m.push(b);}
    if(m.length>=3)loops.push(m);}
  let cellCount=cells.size,maxX=0;for(const k of cells)maxX=Math.max(maxX,+k.split(',')[0]+1);
  return{loops,width:maxX,height:7,cellCount};
}
function ppArea(pts){let a=0;for(let i=0;i<pts.length;i++){const q=pts[(i+1)%pts.length];a+=pts[i][0]*q[1]-q[0]*pts[i][1];}return a/2;}
reg({id:'feature.emboss',group:'feature',summary:'エンボス（面に文字・図形を盛り上げる／彫り込む）。point は平らな面の上の点（図形・文字の置き場所）。図形は sketch（閉じた線のスケッチ。面に垂直に投影して、その位置のまま使う）か text（A-Z 0-9 - . と空白の単純なマス目の文字。size は文字の高さ mm、angle は面内の回転°、point が文字の中心）。height で盛り上げ、depth で彫り込み。対応は平らな面だけ。曲面（円筒など）は断る',
  params:{body:'体',point:'[x,y,z] 面の上の点',sketch:'閉じた線のスケッチid',text:'文字',size:'文字の高さ mm(既定 10)',angle:'文字の回転° (既定 0)',height:'盛り上げの高さ mm',depth:'彫り込みの深さ mm',draft:'抜き勾配°(未対応: 0 のみ)'},
  example:{point:[0,10,0],text:'CAD',size:10,height:1},
  run(p){const f=pickFace(need(p,'point'),p.body,p.tol);if(!f.f.planar)throw new Error('曲面（円筒・球など）にはエンボスできない。いまのエンボスは平らな面だけ（円筒の外側に巻き付ける機能は未対応）');
    if(p.draft!==undefined&&num(p.draft,0)!==0)throw new Error('draft（エンボスの抜き勾配）はまだ未対応（0 のみ）。盛り上げたあとに draft 命令で側面を傾けられる');
    const hasH=p.height!==undefined,hasD=p.depth!==undefined;if(hasH===hasD)throw new Error('height（盛り上げ）か depth（彫り込み）のどちらか1つ');
    const amt=num(hasH?p.height:p.depth,NaN);if(!(amt>0))throw new Error((hasH?'height':'depth')+' は正の数');
    if((p.sketch===undefined)===(p.text===undefined))throw new Error('sketch か text のどちらか1つ');
    const b=f.b,n=f.f.normal.clone().normalize(),P0=vec(p.point);const org=P0.clone().addScaledVector(n,-P0.clone().sub(f.f.center).dot(n));
    const fr=holeFrame(org,n),U=new THREE.Vector3().fromArray(fr.u),V=new THREE.Vector3().crossVectors(n,U).normalize();
    let shapes=[],area=0,kind;
    if(p.text!==undefined){kind='text';const sz=num(p.size,10);if(!(sz>0))throw new Error('size は正の数');const T=ppTextLoops(p.text,0),cs=sz/7,ang=num(p.angle,0)*PP_DEG,ca=Math.cos(ang),sa=Math.sin(ang);
      const cx=T.width/2,cy=3.5;
      for(const lp of T.loops){const pts=lp.map(q=>{const x=(q[0]-cx)*cs,y=(q[1]-cy)*cs;return[x*ca-y*sa,x*sa+y*ca];});shapes.push({type:'poly',pts,closed:true});}
      area=T.cellCount*cs*cs;
    }else{kind='sketch';const sk=ppFindSketch(p.sketch);
      for(const s of sk.shapes){if(s.construction)continue;const o=shapeOutlineUV(s);if(!o.loop)continue;
        const w=o.pts.map(c=>uvToWorld(sk.plane,sk.offset,c[0],c[1]));
        const uv=w.map(q=>{const d=q.clone().sub(org);return[d.dot(U),d.dot(V)];});
        if(s.type==='circle'){const c=uvToWorld(sk.plane,sk.offset,s.cx,s.cy).sub(org);shapes.push({type:'circle',cx:c.dot(U),cy:c.dot(V),r:s.r});area+=Math.PI*s.r*s.r;}
        else{shapes.push({type:'poly',pts:uv,closed:true});area+=Math.abs(ppArea(uv));}}
      if(!shapes.length)throw new Error('スケッチに閉じた図形が無い');
    }
    const ov=Math.min(0.5,amt);const v0=massProps(b).volume;
    const ofs=hasH?-ov:ov;const o2=org.clone().addScaledVector(n,ofs);
    const sk2=wFrame(o2,n,U,shapes,'エンボスの図形');
    const op={type:'extrude',sketchId:sk2.id,depth:amt+ov,mode:'new',label:'エンボスの道具'};if(!hasH)op.invert=true;
    if(!runOp(op))throw new Error('エンボスの図形を押し出せない');
    const nb=wOp(hasH?'union':'subtract',b,lastBody(),{emboss:{kind,text:p.text,height:hasH?amt:null,depth:hasD?amt:null}});
    const v1=massProps(nb).volume;
    return{body:nb.name,kind,mode:hasH?'盛り上げ':'彫り込み',height_mm:hasH?amt:null,depth_mm:hasD?amt:null,shape_area_mm2:round(area,3),added_mm3:round(v1-v0,2),volume_mm3:round(v1,2),limits:'平らな面のみ対応（曲面は断る）。抜き勾配は未対応。文字はマス目の単純な字形'};}});
reg({id:'feature.web',group:'feature',summary:'ウェブ（2つの壁のあいだに渡す薄い補強板）。a と b は板の線の上の点（床の上の高さの点。b は向きを決めるだけ）。線を両側へ伸ばして体の外形の箱で切り、体に合体する。height は高さ mm、draft は抜き勾配（板が上へ細くなる角度°）、lightening は軽量化の丸穴 {count,dia}（等間隔に並べて板だけに開ける）',
  params:{body:'体',a:'[x,y,z] 板の線の点（y が板の底）',b:'[x,y,z] 線の向き（y は無視）',thickness:'板厚 mm',height:'高さ mm（板の底から）',draft:'抜き勾配° (0〜20, 省略=0)',lightening:'{count:穴の数,dia:穴径 mm}',topFillet:'(未対応・指定すると断る)'},
  example:{a:[-30,3,0],b:[30,3,0],thickness:3,height:20,lightening:{count:3,dia:6}},
  run(p){const b=bodyOf(p.body);needBrep(b);if(p.topFillet)throw new Error('先端の丸め topFillet はまだ作っていない（抜き勾配と軽量化穴は使える）');
    const A=vec(need(p,'a')),Bp=vec(need(p,'b')),t=num(p.thickness,NaN),h=num(p.height,NaN),dr=num(p.draft,0);
    if(!(t>0))throw new Error('thickness は正の数');if(!(h>0))throw new Error('height は正の数');if(!(dr>=0&&dr<=20))throw new Error('draft は 0〜20 度');
    const d=h*Math.tan(dr*Math.PI/180);if(!(d<t/2))throw new Error('抜き勾配が大きすぎて先端の厚みが0以下になる（draft を下げるか thickness を上げる）');
    const n=new THREE.Vector3(Bp.x-A.x,0,Bp.z-A.z);if(n.length()<1e-6)throw new Error('a と b の水平位置が同じ（線の向きが決まらない）');n.normalize();
    const up=new THREE.Vector3(0,1,0),u=up.clone().cross(n).normalize();
    const{bb}=bboxCorners(b);const diag=bb.getSize(new THREE.Vector3()).length(),reach=diag*1.5;
    const sk=wFrame(A,n,u,[{type:'poly',pts:[[0,0],[0,0],[0,0],[0,0]],closed:true}],'ウェブの断面');
    const Pl=PLANES[sk.plane],sv=Pl.V.dot(up)>=0?1:-1,su=Pl.U.dot(u)>=0?1:-1;
    sk.shapes=[{type:'poly',pts:[[-t/2*su,0],[t/2*su,0],[(t/2-d)*su,h*sv],[(-t/2+d)*su,h*sv]],closed:true}];rebuildSketchLines(sk);
    const v0=massProps(b).volume;
    if(!runOp({type:'extrude',sketchId:sk.id,depth:reach*2,both:true,mode:'new',label:'ウェブ'}))throw new Error('ウェブの板を作れない');
    let web=lastBody();const clip=wBox(bb.min.clone(),bb.max.clone(),'ウェブの範囲');web=wOp('intersect',web,clip);
    const wb=new THREE.Box3().setFromObject(web.mesh),corn=[];for(const x of[wb.min.x,wb.max.x])for(const z of[wb.min.z,wb.max.z])corn.push(new THREE.Vector3(x,0,z).dot(n));
    const s0=Math.min(...corn),s1=Math.max(...corn);let holes=0;
    const L=p.lightening;if(L&&L.count>0){const cnt=Math.floor(L.count),dia=num(L.dia,NaN);if(!(dia>0&&dia<h))throw new Error('lightening.dia は 0 より大きく高さより小さく');
      for(let i=1;i<=cnt;i++){const s=s0+(s1-s0)*i/(cnt+1),c=new THREE.Vector3(A.x,A.y+h/2,A.z).addScaledVector(n,s-new THREE.Vector3(A.x,0,A.z).dot(n));
        const hs=wFrame(c,u,n,[{type:'circle',cx:0,cy:0,r:dia/2}],'軽量化穴');
        if(!runOp({type:'extrude',sketchId:hs.id,depth:t+4,both:true,mode:'new',label:'軽量化穴'}))throw new Error('軽量化穴の道具を作れない');
        web=wOp('subtract',web,lastBody());holes++;}}
    web=wOp('union',b,web,{web:{thickness:t,height:h,draft:dr,a:A.toArray(),b:Bp.toArray(),lightening:L||null}});
    const v1=massProps(web).volume;if(!(v1>v0+1e-6))throw new Error('ウェブが体に届かず、体積が増えない（a の高さと線の位置を確かめる）');
    if(typeof occtShapeCount==='function'&&occtShapeCount(web.occtShape,OCCT.TopAbs_ShapeEnum.TopAbs_SOLID)!==1)throw new Error('ウェブが体につながらず、離れた塊になった');
    return{body:web.name,thickness:t,height:h,draft:dr,holes,span_mm:round(s1-s0,3),added_mm3:round(v1-v0,2),volume_mm3:round(v1,2)};}});
reg({id:'feature.dome',group:'feature',summary:'ドーム（平らな面の盛り上がり・凹み）。point は上向き/下向き（法線 ±Y）の面の上の点で、ドームの中心。kind: round=球冠（底の半径 radius・高さ height）/ elliptical=半楕円体（半径 radius・高さ height）/ continuous=外周でなめらかに面へつながる曲面（接線連続、高さ height・半径 radius）。direction: out=盛り上げ / in=凹ませる',
  params:{body:'体',point:'[x,y,z] 面の上の中心',kind:'round|elliptical|continuous',radius:'底の半径 mm',height:'高さ mm',direction:'out|in(既定 out)',segments:'曲線の分割数(既定 64)'},
  example:{point:[0,20,0],kind:'round',radius:10,height:5},
  run(p){const f=pickFace(need(p,'point'),p.body,p.tol);if(!f.f.planar||Math.abs(f.f.normal.y)<0.99)throw new Error('ドームを付けられるのは、上向きか下向きの平らな面（法線が ±Y）だけ。inspect.faces で面を選ぶ');
    const b=f.b,kind=p.kind||'round',a=num(p.radius,NaN),h=num(p.height,NaN),dir=p.direction||'out';if(!['round','elliptical','continuous'].includes(kind))throw new Error('kind は round/elliptical/continuous');
    if(!(a>0&&h>0))throw new Error('radius と height は正の数');if(!['out','in'].includes(dir))throw new Error('direction は out/in');
    const sgn=(f.f.normal.y>0?1:-1)*(dir==='out'?1:-1),yF=f.f.center.y,P=vec(p.point),N=Math.max(16,Math.floor(num(p.segments,64)));
    let prof=[];
    if(kind==='round'){const rho=(a*a+h*h)/(2*h),th=Math.asin(Math.min(1,a/rho));const th1=h>a?Math.PI-Math.asin(a/rho):th;for(let i=0;i<=N;i++){const q=th1*i/N;prof.push([rho*Math.sin(q),yF+sgn*(h-rho+rho*Math.cos(q))]);}}
    else if(kind==='elliptical'){for(let i=0;i<=N;i++){const q=Math.PI/2*i/N;prof.push([a*Math.sin(q),yF+sgn*h*Math.cos(q)]);}}
    else{for(let i=0;i<=N;i++){const r=a*i/N;prof.push([r,yF+sgn*h*(1+Math.cos(Math.PI*r/a))/2]);}}
    prof[prof.length-1][1]=yF;prof[0][0]=0;
    const sk0=REG.get('sketch.create').run({plane:'front',shapes:[{type:'poly',pts:prof,closed:false}]});const sk=sketches.find(s=>s.id===sk0.sketchId);
    const v0=massProps(b).volume;
    if(!runOp({type:'revolve',sketchId:sk.id,deg:360,label:'ドームの道具'}))throw new Error('ドームの道具を回転で作れない');
    if(Math.abs(P.x)+Math.abs(P.z)>1e-9&&!runOp({type:'move',bodyIdxs:[idxOf(lastBody())],dx:P.x,dy:0,dz:P.z}))throw new Error('ドームの道具を動かせない');
    const nb=wOp(sgn>0?'union':'subtract',b,lastBody(),{dome:{kind,radius:a,height:h,direction:dir}});const v1=massProps(nb).volume;
    return{body:nb.name,kind,direction:dir,added_mm3:round(v1-v0,2),volume_mm3:round(v1,2)};}});
// コブ継ぎ（指継ぎ・タブ＆スロット）: 2枚の板が角で重なる「継手の箱」（2枚の外形の重なり）を、長い辺の向きに区切って、
//   A が残す区間は B から削り、B が残す区間は A から（clearance だけ広げて）削る。→ かみ合い、すき間は clearance。
function jnPlates(p){const A=bodyOf(need(p,'a')),B=bodyOf(need(p,'b'));if(A===B)throw new Error('a と b は別の体');needBrep(A);needBrep(B);
  const ba=bboxCorners(A).bb,bb=bboxCorners(B).bb,mn=ba.min.clone().max(bb.min),mx=ba.max.clone().min(bb.max);
  if(!(mx.x-mn.x>-1e-6&&mx.y-mn.y>-1e-6&&mx.z-mn.z>-1e-6)||Math.min(mx.x-mn.x,mx.y-mn.y,mx.z-mn.z)<1e-6)throw new Error('2枚の板が角で重なっていない（継手の箱ができない）。板の端どうしを板厚ぶん重ねておく');
  const sz=[mx.x-mn.x,mx.y-mn.y,mx.z-mn.z];let ax=p.axis?{x:0,y:1,z:2}[String(p.axis).toLowerCase()]:sz.indexOf(Math.max(...sz));if(ax===undefined||ax<0)throw new Error('axis は x/y/z');
  return{A,B,mn,mx,ax,L:sz[ax]};}
function jnCut(body,mn,mx,ax,s,e){const lo=mn.clone(),hi=mx.clone(),k=['x','y','z'][ax];lo[k]=s;hi[k]=e;return wOp('subtract',body,wBox(lo,hi,'継手の切り欠き'));}
function jnRun(J,ownA,c,kind,meta){
  const k=['x','y','z'][J.ax],lo=J.mn[k],hi=J.mx[k],iv=ownA.slice().sort((x,y)=>x[0]-y[0]);const gaps=[];let cur=lo;
  for(const [s,e] of iv){if(s>cur+1e-6)gaps.push([cur,s]);cur=Math.max(cur,e);}if(cur<hi-1e-6)gaps.push([cur,hi]);
  let nameA=J.A.name,nameB=J.B.name;const find=(nm)=>bodies.find(x=>x.name===nm);
  for(const [s,e] of iv){const r=jnCut(find(nameB),J.mn,J.mx,J.ax,s,e);nameB=r.name;}
  for(const [s,e] of gaps){const r=jnCut(find(nameA),J.mn,J.mx,J.ax,s-c,e+c);nameA=r.name;}
  return{a:nameA,b:nameB,tabs:iv.length,gaps:gaps.length,axis:k,length_mm:round(hi-lo,3),from:round(lo,3)};}
reg({id:'joinery.finger',group:'feature',summary:'指継ぎ（フィンガージョイント）。角で板厚ぶん重ねた2枚の板 a と b の継ぎ目（長い辺の向き axis）を、等しい幅の区間に区切り、交互にかみ合う指にする。count は区間の数（偶数なら1つ足して奇数にする）、または fingerWidth（指の幅 mm）。clearance は指のあいだのすき間 mm。first は最初の区間を残す側（既定 a）',
  params:{a:'板A（体）',b:'板B（体）',axis:'x|y|z 継ぎ目の向き(省略=重なりの長い向き)',count:'区間の数',fingerWidth:'指の幅 mm（count の代わり）',clearance:'すき間 mm(既定 0.1)',first:'a|b'},
  example:{a:0,b:1,count:11,clearance:0.2},
  run(p){const J=jnPlates(p),c=num(p.clearance,0.1);if(!(c>=0))throw new Error('clearance は 0 以上');let n=p.count!==undefined?Math.floor(+p.count):Math.round(J.L/num(p.fingerWidth,NaN));
    if(!(n>=3))throw new Error('count（3 以上）か fingerWidth（長さの 1/3 以下）が要る');if(n%2===0)n++;const w=J.L/n,k=['x','y','z'][J.ax],lo=J.mn[k],ownA=[];
    for(let i=(p.first==='b'?1:0);i<n;i+=2)ownA.push([lo+i*w,lo+(i+1)*w]);
    const r=jnRun(J,ownA,c,'finger');return Object.assign(r,{segments:n,width_mm:round(w,4),clearance:c,box:{min:J.mn.toArray().map(x=>round(x,3)),max:J.mx.toArray().map(x=>round(x,3))}});}});
reg({id:'joinery.tab_slot',group:'feature',summary:'タブ＆スロット。板A の継ぎ目に count 個のタブ（幅 tabWidth）を等間隔に残し、板B にはそのスロットを開ける。clearance だけすき間を作る。positions（軸の座標のリスト）でタブの中心を直接指定してもよい',
  params:{a:'タブを持つ板（体）',b:'スロットを開ける板（体）',axis:'x|y|z',count:'タブの数(既定 3)',tabWidth:'タブの幅 mm',positions:'[tabの中心の座標,...]',clearance:'すき間 mm(既定 0.1)'},
  example:{a:0,b:1,count:3,tabWidth:8,clearance:0.2},
  run(p){const J=jnPlates(p),c=num(p.clearance,0.1),tw=num(p.tabWidth,NaN);if(!(tw>0))throw new Error('tabWidth は正の数');const k=['x','y','z'][J.ax],lo=J.mn[k];let pos;
    if(Array.isArray(p.positions)&&p.positions.length)pos=p.positions.map(Number);else{const n=Math.max(1,Math.floor(num(p.count,3)));pos=[];for(let i=0;i<n;i++)pos.push(lo+J.L*(i+0.5)/n);}
    const ownA=pos.map(x=>[x-tw/2,x+tw/2]);if(ownA.some(([s,e])=>s<lo-1e-6||e>lo+J.L+1e-6))throw new Error('タブが継ぎ目の長さ（'+round(J.L,2)+' mm）からはみ出す');
    const r=jnRun(J,ownA,c,'tab_slot');return Object.assign(r,{tabWidth:tw,clearance:c,positions:pos.map(x=>round(x,3))});}});
reg({id:'joinery.dogbone',group:'feature',summary:'ドッグボーン（CNC のビットが入らない内角の逃げ）。corners は、ポケットやスロットの内角（頂点）の座標。各頂点を中心に、ビット半径 bitRadius の円筒（bit=dogbone）か一辺 2×bitRadius の角（bit=tbone）を axis の向きに貫通で削る。内角1つで円は 3/4 πr² だけ材料側へ余分に削れる',
  params:{body:'体',corners:'[[x,y,z],...] 内角の頂点',axis:'x|y|z 貫通の向き(既定 y)',bitRadius:'ビット半径 mm',bit:'dogbone|tbone'},
  example:{body:0,corners:[[0,0,0]],axis:'y',bitRadius:1.5},
  run(p){const b=bodyOf(p.body);needBrep(b);const cs=need(p,'corners');if(!Array.isArray(cs)||!cs.length)throw new Error('corners は点の配列');const r=num(p.bitRadius,NaN);if(!(r>0))throw new Error('bitRadius は正の数');
    const bit=p.bit||'dogbone';if(!['dogbone','tbone'].includes(bit))throw new Error('bit は dogbone/tbone');const ak=String(p.axis||'y').toLowerCase(),ai={x:0,y:1,z:2}[ak];if(ai===undefined)throw new Error('axis は x/y/z');
    const{bb}=bboxCorners(b),len=bb.getSize(new THREE.Vector3()).length()*2,v0=massProps(b).volume;let cur=b;
    for(const q of cs){const c=vec(q);let tool;
      if(bit==='tbone'){const mn=c.clone().subScalar(r),mx=c.clone().addScalar(r);mn.setComponent(ai,bb.min.getComponent(ai)-1);mx.setComponent(ai,bb.max.getComponent(ai)+1);tool=wBox(mn,mx,'T字の逃げ');}
      else{const n=new THREE.Vector3();n.setComponent(ai,1);const sk=frameSk2(c,n,[{type:'circle',cx:0,cy:0,r}],'ドッグボーンの道具');
        if(!runOp({type:'extrude',sketchId:sk.id,depth:len,both:true,mode:'new',label:'ドッグボーンの道具'}))throw new Error('逃げの道具を作れない');tool=lastBody();}
      cur=wOp('subtract',cur,tool,{dogbone:{r,bit}});}
    return{body:cur.name,corners:cs.length,bitRadius:r,bit,removed_mm3:round(v0-massProps(cur).volume,3)};}});
function frameSk2(origin,n,shapes,name){const sk=addSketchData('floor',0,shapes);sk.frame=holeFrame(origin,n);registerSketchFrame(sk);sk.name=name;return sk;}
reg({id:'joinery.export',group:'feature',readonly:true,summary:'板ごとの切断用の外形を SVG と DXF で出す。各板のいちばん大きい平らな面を、外形（層 OUTLINE）と穴・切り欠きの内側の輪郭（層 HOLE）にして、板を横に並べる（間隔 gap）',
  params:{bodies:'体のリスト(省略=すべて)',gap:'板の間隔 mm(既定 10)'},example:{bodies:[0,1]},
  run(p){const list=(Array.isArray(p.bodies)&&p.bodies.length?p.bodies.map(x=>bodyOf(x)):bodies.slice()),gap=num(p.gap,10),plates=[];let xoff=0;
    for(const b of list){ensureBodyCadDetails(b);const fm=b.mesh.geometry.userData?.occtFaceIndices;if(!fm)throw new Error('「'+b.name+'」は B-rep の体でない');
      b.mesh.updateMatrixWorld(true);const P=b.topo.p,M=b.mesh.matrixWorld;let best=null;const seen=new Set();
      for(let fi=0;fi<fm.length;fi++){const m=fm[fi];if(seen.has(m))continue;seen.add(m);const it=b.occtFaces[m];if(!it||!it.planar)continue;const f=floodFace(b,fi);let ar=0;
        for(const t of f.tris){const a=new THREE.Vector3().fromBufferAttribute(P,3*t),b2=new THREE.Vector3().fromBufferAttribute(P,3*t+1),c=new THREE.Vector3().fromBufferAttribute(P,3*t+2);ar+=b2.clone().sub(a).cross(c.clone().sub(a)).length()/2;}
        if(!best||ar>best.ar)best={f,ar};}
      if(!best)throw new Error('「'+b.name+'」に平らな面が無い');
      const n=best.f.normal.clone().normalize(),ref=Math.abs(n.y)<0.9?new THREE.Vector3(0,1,0):new THREE.Vector3(1,0,0),u=ref.clone().addScaledVector(n,-ref.dot(n)).normalize(),v=n.clone().cross(u);
      const V=i=>new THREE.Vector3(P.getX(i),P.getY(i),P.getZ(i)).applyMatrix4(M);
      const segs=regionBoundary(best.f).map(([a,c])=>[V(a),V(c)].map(w=>[+w.dot(u).toFixed(4),+w.dot(v).toFixed(4)]));
      const loops=chainOpenProfiles(segs).filter(l=>l.length>=3&&Math.abs(polyArea2(l))>1e-6);if(!loops.length)throw new Error('外形をたどれない');
      const areas=loops.map(l=>Math.abs(polyArea2(l))),oi=areas.indexOf(Math.max(...areas));const xs=loops[oi].map(q=>q[0]),ys=loops[oi].map(q=>q[1]),x0=Math.min(...xs),y0=Math.min(...ys),w=Math.max(...xs)-x0,hh=Math.max(...ys)-y0;
      plates.push({body:b.name,normal:n.toArray().map(x=>round(x,3)),width:round(w,3),height:round(hh,3),loops:loops.map((l,i)=>({layer:i===oi?'OUTLINE':'HOLE',area:round(areas[i],3),pts:l.map(q=>[round(q[0]-x0+xoff,4),round(q[1]-y0,4)])}))});xoff+=w+gap;}
    const W=xoff,H=Math.max(...plates.map(x=>x.height));const dl=[];const dxf=(c,v)=>{dl.push(String(c));dl.push(String(v));};
    dxf(0,'SECTION');dxf(2,'TABLES');dxf(0,'TABLE');dxf(2,'LAYER');dxf(70,2);for(const [nm,col] of [['OUTLINE',7],['HOLE',5]]){dxf(0,'LAYER');dxf(2,nm);dxf(70,0);dxf(62,col);dxf(6,'CONTINUOUS');}dxf(0,'ENDTAB');dxf(0,'ENDSEC');dxf(0,'SECTION');dxf(2,'ENTITIES');
    let nLine=0;const sv=[];
    for(const pl of plates)for(const lp of pl.loops){const q=lp.pts;for(let i=0;i<q.length;i++){const a=q[i],c=q[(i+1)%q.length];dxf(0,'LINE');dxf(8,lp.layer);dxf(10,a[0]);dxf(20,a[1]);dxf(30,0);dxf(11,c[0]);dxf(21,c[1]);dxf(31,0);nLine++;}
      sv.push('<path data-layer="'+lp.layer+'" d="M'+q.map(a=>a[0]+' '+round(H-a[1],4)).join(' L')+' Z" fill="none" stroke="'+(lp.layer==='OUTLINE'?'#000':'#06c')+'" stroke-width="0.2"/>');}
    dxf(0,'ENDSEC');dxf(0,'EOF');
    return{plates,dxf:dl.join('\n'),svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+round(W,2)+' '+round(H,2)+'" width="'+round(W,2)+'mm" height="'+round(H,2)+'mm">'+sv.join('')+'</svg>',layers:{OUTLINE:plates.length,HOLE:plates.reduce((s,x)=>s+x.loops.length-1,0)},entities:{lines:nLine,paths:sv.length}};}});
// ---- 樹脂部品: ボス・リップ・スナップフィット・成形チェック（2026-12-18 第6波 B）-----------------------------
// どれも既存の操作（押し出し・ロフト・体どうしの足し引き・丸め）の組み合わせ。履歴に操作として積まれるので、保存→読み直し・数値の編集ができる。
function plPolySk(O,n,u,pts,name){ // 世界座標の点 pts を、O を通り法線 n・横軸 u の平面スケッチの多角形にする
  const sk=wFrame(O,n,u,[{type:'poly',pts:[[0,0],[1,0],[0,1]],closed:true}],name),Pl=PLANES[sk.plane];
  sk.shapes=[{type:'poly',pts:pts.map(w=>[w.clone().sub(Pl.O).dot(Pl.U),w.clone().sub(Pl.O).dot(Pl.V)]),closed:true}];rebuildSketchLines(sk);return sk;}
function plExtrude(sk,depth,both,label){if(!runOp({type:'extrude',sketchId:sk.id,depth,both:!!both,mode:'new',label}))throw new Error(label+'を作れない');return lastBody();}
function plPlateThickness(b,P0,N){let best=null;for(const f of (b.occtFaces||[])){if(!f.planar||!f.normal||!f.center||f.normal.dot(N)>-0.999)continue;const d=f.center.clone().sub(P0).dot(N)*-1;if(d>1e-6&&(!best||d<best))best=d;}return best;}
reg({id:'feature.boss',group:'feature',summary:'ボス（ねじ・ピン用の円柱の取り付け柱）。平らな面の上の点 point に、外径 outerDia・高さ height の円柱を立てて体に合体し、下穴 holeDia（thread:"M3" ならねじの下穴径）を開ける。ribs は根元の補強リブ {count,thickness,height,width,shape:tri|rect}、baseFillet は根元の丸め、draft は柱の抜き勾配°。肉厚の目安 (外径−穴径)/2 が板厚の0.6倍を超えると警告（ヒケ＝表面のへこみ対策）',
  params:{body:'体(省略=点に近い面の体)',point:'[x,y,z] 面の上の柱の中心',outerDia:'外径 mm',holeDia:'下穴径 mm(省略か0=穴なし)',thread:'"M3" など（下穴径を表から決める）',height:'柱の高さ mm',holeDepth:'穴の深さ mm(既定=柱の高さ。板まで掘るなら大きく)',ribs:'{count:本数,thickness:厚み,height:高さ(既定=柱の高さの0.8),width:柱の外からの張り出し(既定=外径/2),shape:"tri"|"rect",angle:最初の角度°}',baseFillet:'根元の丸め半径 mm',draft:'抜き勾配°(柱が上へ細くなる)',plateThickness:'板厚 mm(省略=向かい側の面から測る)'},
  example:{point:[0,10,0],outerDia:8,holeDia:3,height:10},
  run(p){const site=ckHoleSite(p,'ボスを立てるのは平らな面か円筒の側面だけ（inspect.faces で面を選ぶ）');
    const b=site.b,N=site.N,P=vec(p.point),P0=site.p0;
    const thread=p.thread?parseThread(p.thread):null,Do=num(p.outerDia,NaN),hd=p.holeDia!==undefined?+p.holeDia:(thread?thread.tapDrill:0),h=num(p.height,NaN),dr=num(p.draft,0),bf=num(p.baseFillet,0);
    if(!(Do>0))throw new Error('outerDia は正の数');if(!(h>0))throw new Error('height は正の数');if(!(hd>=0&&hd<Do))throw new Error('holeDia は 0 以上で外径より小さく');if(!(dr>=0&&dr<=20))throw new Error('draft は 0〜20 度');
    const R=Do/2,rTop=R-h*Math.tan(dr*Math.PI/180);if(!(rTop>hd/2+0.2))throw new Error('抜き勾配が大きすぎて、先端の肉厚がなくなる');
    const holeDepth=p.holeDepth!==undefined?+p.holeDepth:h;if(hd>0&&!(holeDepth>0))throw new Error('holeDepth は正の数');
    const Rb=p.ribs?Object.assign({count:0,shape:'tri',angle:0},p.ribs):null;if(Rb){Rb.count=Math.floor(num(Rb.count,0));Rb.thickness=num(Rb.thickness,NaN);Rb.height=num(Rb.height,h*0.8);Rb.width=num(Rb.width,R);
      if(Rb.count>0){if(!(Rb.thickness>0&&Rb.height>0&&Rb.height<=h+1e-9&&Rb.width>0))throw new Error('ribs は thickness>0・0<height<=柱の高さ・width>0');if(!['tri','rect'].includes(Rb.shape))throw new Error('ribs.shape は tri/rect');}}
    const u=new THREE.Vector3().fromArray(holeFrame(P0,N).u),v=N.clone().cross(u).normalize(),v0=massProps(b).volume,wall=(Do-hd)/2,warnings=[];
    const plate=p.plateThickness!==undefined?+p.plateThickness:plPlateThickness(b,P0,N);
    if(hd>0&&plate&&wall>0.6*plate+1e-9)warnings.push('肉厚の目安 (外径−穴径)/2 = '+round(wall,3)+' mm が板厚 '+round(plate,3)+' mm の0.6倍（'+round(0.6*plate,3)+' mm）を超える。ヒケ（表面のへこみ）が出やすい。外径を小さくするか穴を大きく');
    let tool;
    if(dr>0&&site.cyl)throw new Error('円筒の側面のボスでは、抜き勾配はまだ使えない');
    if(dr>0){const A=frameSketch(P0,N,[{type:'circle',cx:0,cy:0,r:R}],'ボス 根元'),B=frameSketch(P0.clone().addScaledVector(N,h),N,[{type:'circle',cx:0,cy:0,r:rTop}],'ボス 先端');
      if(!runOp({type:'loft',sections:[{kind:'sketch',sketchId:A.id},{kind:'sketch',sketchId:B.id}],label:'ボス'}))throw new Error('ボスの柱を作れない');tool=lastBody();}
    else if(site.cyl){if(R>=site.cyl.r)throw new Error('円筒の側面のボスは、外径を円筒の直径より小さく');if(p.ribs||bf>0)throw new Error('円筒の側面のボスでは、リブ・根元の丸めはまだ使えない');
      const sag=site.cyl.r-Math.sqrt(site.cyl.r*site.cyl.r-R*R)+0.05; // 柱を円筒にめり込ませて、すき間なく合体する
      tool=plExtrude(frameSketch(P0.clone().addScaledVector(N,-sag),N,[{type:'circle',cx:0,cy:0,r:R}],'ボス'),h+sag,false,'ボス');}
    else tool=plExtrude(frameSketch(P0,N,[{type:'circle',cx:0,cy:0,r:R}],'ボス'),h,false,'ボス');
    let nrib=0;
    if(Rb&&Rb.count>0){const ov=Math.min(0.5,(R-hd/2)/2),Rs=R-ov;
      for(let i=0;i<Rb.count;i++){const a=(Rb.angle+360*i/Rb.count)*Math.PI/180,e=u.clone().multiplyScalar(Math.cos(a)).addScaledVector(v,Math.sin(a)),tg=N.clone().cross(e).normalize();
        const A=P0.clone().addScaledVector(e,Rs),B=P0.clone().addScaledVector(e,R+Rb.width),C=A.clone().addScaledVector(N,Rb.height),D=B.clone().addScaledVector(N,Rb.height);
        const sk=plPolySk(P0,tg,e,Rb.shape==='tri'?[A,B,C]:[A,B,D,C],'ボスのリブ');const rb=plExtrude(sk,Rb.thickness,true,'ボスのリブ');tool=wOp('union',tool,rb);nrib++;}}
    let nb=wOp('union',b,tool,{boss:{outerDia:Do,holeDia:hd,height:h,draft:dr,baseFillet:bf,thread:thread?thread.name:null,ribs:Rb&&Rb.count>0?Rb:null}});
    if(bf>0){if(!(bf<h))throw new Error('baseFillet は柱の高さより小さく');const seeds=[],seen=new Set();const na=Math.max(1,nrib);
      for(let i=0;i<na;i++){const a=((Rb&&Rb.count>0?Rb.angle+360*(i+0.5)/Rb.count:0))*Math.PI/180,q=P0.clone().addScaledVector(u,R*Math.cos(a)).addScaledVector(v,R*Math.sin(a));
        let s;try{s=pickEdge(q.toArray(),idxOf(nb),Math.max(1,R*0.3));}catch(e){continue;}if(!seen.has(s.c)){seen.add(s.c);seeds.push(s);}}
      if(!seeds.length)throw new Error('根元の辺が見つからない');
      if(!runOp({type:'edgeop',op:'fillet',edges:seeds.map(s=>edgeSig(s.b,s.c)),r:bf}))throw new Error('根元を丸められない（半径を小さくする。リブがあるときは丸めが難しい）');nb=lastBody();}
    if(hd>0){const eps=1,sk=frameSketch(P0.clone().addScaledVector(N,h+eps),N.clone().negate(),[{type:'circle',cx:0,cy:0,r:hd/2}],'ボスの穴の道具');const t2=plExtrude(sk,eps+holeDepth,false,'ボスの穴の道具');
      nb=wOp('subtract',nb,t2,{hole:{kind:'hole',type:'simple',through:false,part:'main',p:P0.clone().addScaledVector(N,h).toArray().map(x=>round(x,4)),d:N.clone().negate().toArray().map(x=>round(x,4)),dia:round(hd,4),depth:holeDepth,thread:thread?thread.name:null,tapDrill:thread?thread.tapDrill:null,sketchId:sk.id,label:(thread?thread.name:'\u00D8'+round(hd,3))+' ↧'+holeDepth}});}
    const v1=massProps(nb).volume;if(typeof occtShapeCount==='function'&&occtShapeCount(nb.occtShape,OCCT.TopAbs_ShapeEnum.TopAbs_SOLID)!==1)throw new Error('ボスが体につながらず、離れた塊になった');
    return{body:nb.name,outerDia:Do,holeDia:hd,height:h,draft:dr,wall_mm:round(wall,4),plate_mm:plate?round(plate,3):null,ribs:nrib,baseFillet:bf,thread:thread?thread.name:null,added_mm3:round(v1-v0,3),volume_mm3:round(v1,3),warnings,ok:warnings.length===0};}});
// ---- リップ（嵌合の縁）: 箱の開口の縁（壁の上面）に、突き出す縁(lip)か溝(groove)を作る ------------------------------
function lpRim(b,pt,tol){const f=pickFace(pt,idxOf(b),tol);if(!f.f.planar)throw new Error('リップを付けるのは、開口の縁の平らな面（壁の上面）');
  const n=f.f.normal.clone().normalize(),ax=['x','y','z'].findIndex(k=>Math.abs(n[k])>0.999);if(ax<0)throw new Error('縁の面の法線が軸に平行でない（直線の矩形の開口だけ対応）');
  ensureBodyCadDetails(b);const fm=b.mesh.geometry.userData&&b.mesh.geometry.userData.occtFaceIndices;if(!fm)throw new Error('B-rep の体でない');const m=b.occtFaces.indexOf(f.f),fi=fm.findIndex(x=>x===m);if(fi<0)throw new Error('面の三角形が見つからない');
  b.mesh.updateMatrixWorld(true);const P=b.topo.p,M=b.mesh.matrixWorld,ia=(ax+1)%3,ib=(ax+2)%3;const V=i=>new THREE.Vector3(P.getX(i),P.getY(i),P.getZ(i)).applyMatrix4(M);
  const segs=regionBoundary(floodFace(b,fi)).map(([a,c])=>[V(a),V(c)].map(w=>[+w.getComponent(ia).toFixed(4),+w.getComponent(ib).toFixed(4)]));
  const loops=chainOpenProfiles(segs).filter(l=>l.length>=3&&Math.abs(polyArea2(l))>1e-6);if(loops.length<2)throw new Error('この面は輪（縁）になっていない。開口のまわりの壁の上面の点を指す');
  const ar=loops.map(l=>Math.abs(polyArea2(l))),bb=l=>{const xs=l.map(q=>q[0]),ys=l.map(q=>q[1]);return[Math.min(...xs),Math.max(...xs),Math.min(...ys),Math.max(...ys)];};
  const io=ar.indexOf(Math.max(...ar)),ii=ar.indexOf(Math.min(...ar)),out=bb(loops[io]),inn=bb(loops[ii]);
  for(const [r,a] of [[out,ar[io]],[inn,ar[ii]]])if(Math.abs((r[1]-r[0])*(r[3]-r[2])-a)>0.01*a)throw new Error('開口が矩形でない（直線の矩形の開口だけ対応）');
  return{ax,ia,ib,sgn:n.getComponent(ax)>0?1:-1,y0:f.f.center.getComponent(ax),inn,out};}
function lpBox(R,r,lo,hi,label){const mn=new THREE.Vector3(),mx=new THREE.Vector3();mn.setComponent(R.ax,lo);mx.setComponent(R.ax,hi);mn.setComponent(R.ia,r[0]);mx.setComponent(R.ia,r[1]);mn.setComponent(R.ib,r[2]);mx.setComponent(R.ib,r[3]);return wBox(mn,mx,label);}
const lpEx=(r,d)=>[r[0]-d,r[1]+d,r[2]-d,r[3]+d],lpArea=r=>(r[1]-r[0])*(r[3]-r[2]);
function lpDo(b,pt,type,h,t,c,tol){const R=lpRim(b,pt,tol),y0=R.y0,s=R.sgn;let nb,ring;
  if(type==='lip'){const o=lpEx(R.inn,t);if(o[0]<R.out[0]-1e-6||o[1]>R.out[1]+1e-6||o[2]<R.out[2]-1e-6||o[3]>R.out[3]+1e-6)throw new Error('リップの厚み '+t+' が壁の厚みを超える（壁の上面からはみ出す）');
    const ov=Math.min(0.5,h),outer=lpBox(R,o,s>0?y0-ov:y0-h,s>0?y0+h:y0+ov,'リップ');const inner=lpBox(R,R.inn,y0-2*h-2,y0+2*h+2,'リップの内側');const tool=wOp('subtract',outer,inner);
    ring=lpArea(o)-lpArea(R.inn);nb=wOp('union',b,tool,{lip:{type,height:h,thickness:t,clearance:c}});}
  else{const o=lpEx(R.inn,t+c),i2=lpEx(R.inn,-c);if(i2[1]-i2[0]<=0||i2[3]-i2[2]<=0)throw new Error('clearance が開口に対して大きすぎる');
    if(o[0]<R.out[0]+0.2||o[1]>R.out[1]-0.2||o[2]<R.out[2]+0.2||o[3]>R.out[3]-0.2)throw new Error('溝（厚み+すき間 '+round(t+c,3)+' mm）が壁の上面に収まらない（壁の厚みを確かめる）');
    const outer=lpBox(R,o,s>0?y0-(h+c):y0-1,s>0?y0+1:y0+(h+c),'溝'),inner=lpBox(R,i2,y0-2*h-2*c-2,y0+2*h+2*c+2,'溝の内側');const tool=wOp('subtract',outer,inner);
    ring=lpArea(o)-lpArea(i2);nb=wOp('subtract',b,tool,{lip:{type,height:h,thickness:t,clearance:c}});}
  return{nb,ring,R};}
function lpArgs(p){const type=p.type||'lip';if(!['lip','groove'].includes(type))throw new Error('type は lip/groove');const h=num(p.height,NaN),t=num(p.thickness,NaN),c=num(p.clearance,0);
  if(!(h>0&&t>0))throw new Error('height と thickness は正の数');if(!(c>=0))throw new Error('clearance は 0 以上');return{type,h,t,c};}
reg({id:'feature.lip',group:'feature',summary:'リップ（箱のふたと本体を合わせる段の縁）。point は開口のまわりの壁の上面（縁）の上の点。type:"lip"=開口の内側の面に沿って突き出す縁（厚み thickness・高さ height）/ "groove"=縁に切る溝（幅=thickness+clearance×2・深さ=height+clearance）。直線の矩形の開口（箱）だけ対応',
  params:{body:'体(省略=点に近い面の体)',point:'[x,y,z] 開口の縁（壁の上面）の上の点',type:'lip|groove',height:'高さ(深さ) mm',thickness:'縁の厚み mm',clearance:'嵌合のすき間 mm(groove のとき広げる。既定0)'},
  example:{point:[0,30,-28],type:'lip',height:3,thickness:1.5},
  run(p){const b=bodyOf(p.body!==undefined?p.body:idxOf(pickFace(need(p,'point'),undefined,p.tol).b)),a=lpArgs(p);needBrep(b);const v0=massProps(b).volume,r=lpDo(b,need(p,'point'),a.type,a.h,a.t,a.c,p.tol),v1=massProps(r.nb).volume;
    return{body:r.nb.name,type:a.type,height:a.h,thickness:a.t,clearance:a.c,opening_mm:[round(r.R.inn[1]-r.R.inn[0],3),round(r.R.inn[3]-r.R.inn[2],3)],ring_area_mm2:round(r.ring,3),added_mm3:round(v1-v0,3),volume_mm3:round(v1,3)};}});
reg({id:'feature.lip_pair',group:'feature',summary:'リップの組。本体 a の縁にリップ（突き出す縁）、ふた b の縁に溝を、すき間 clearance つきで一度に作る。pointA と pointB はそれぞれの縁（壁の上面）の上の点。2つの体の開口は同じ大きさの矩形（同じ位置）にしておく',
  params:{a:'本体（リップを付ける体）',b:'ふた（溝を切る体）',pointA:'[x,y,z] 本体の縁の上の点',pointB:'[x,y,z] ふたの縁の上の点',height:'リップの高さ mm',thickness:'リップの厚み mm',clearance:'嵌合のすき間 mm(既定 0.2)'},
  example:{a:0,b:1,pointA:[0,30,-28],pointB:[0,32,-28],height:3,thickness:1.5,clearance:0.2},
  run(p){const A=bodyOf(need(p,'a')),B=bodyOf(need(p,'b'));if(A===B)throw new Error('a と b は別の体');needBrep(A);needBrep(B);const a=lpArgs(Object.assign({},p,{type:'lip',clearance:p.clearance!==undefined?p.clearance:0.2}));
    const nameB=B.name,va=massProps(A).volume,vb=massProps(B).volume;const ra=lpDo(A,need(p,'pointA'),'lip',a.h,a.t,a.c,p.tol);const B2=bodies.find(x=>x.name===nameB);if(!B2)throw new Error('ふたの体が見つからない');
    const rb=lpDo(B2,need(p,'pointB'),'groove',a.h,a.t,a.c,p.tol);
    return{lipBody:ra.nb.name,grooveBody:rb.nb.name,height:a.h,thickness:a.t,clearance:a.c,lip_added_mm3:round(massProps(ra.nb).volume-va,3),groove_removed_mm3:round(vb-massProps(rb.nb).volume,3)};}});
// ---- スナップフィット（片持ちのかぎ）-------------------------------------------------------------------------
// 許容ひずみの目安（短期の組み付け・%）。材料や温度で変わるので目安。allowable_pct で上書きできる
const SNAP_MAT={ABS:2.0,PC:2.5,PA:4.0,POM:6.0,PP:5.0};
reg({id:'feature.snap',group:'feature',summary:'スナップフィット（片持ちのかぎ）。面の上の点 point に、面から立つ曲がるアーム（長さ armLength・幅 armWidth・厚み armThickness）と、先端のかぎ（高さ hookHeight・出っ張り hookDepth）を作る。かぎは dir の向きに出る。leadAngle=入れやすい斜面の角（アームに垂直な面から°。大きいほど急で、0=平らな上面）、returnAngle=戻り止めの面の傾き（0=直角で外れにくい）。曲げの目安 ε=1.5·h·y/L²（h=アーム厚・y=たわみ・L=アーム長）を材料の許容ひずみと比べる（一次近似）',
  params:{body:'体(省略=点に近い面の体)',point:'[x,y,z] アームの根元の位置（面の上）',dir:'[x,y,z] かぎの出る向き（面に平行。省略=面の横軸）',armLength:'アーム長 mm',armWidth:'アーム幅 mm',armThickness:'アーム厚 mm',hookHeight:'かぎの高さ mm',hookDepth:'かぎの出っ張り mm（=たわみ）',leadAngle:'入れやすい斜面の角°（アームに垂直な面から。既定30）',returnAngle:'戻り止めの傾き°(既定0)',material:'ABS|PC|PA|POM|PP',allowable_pct:'許容ひずみ %（材料の代わり）',deflection:'たわみ mm(省略=hookDepth)'},
  example:{point:[0,5,0],armLength:20,armWidth:6,armThickness:2,hookHeight:2,hookDepth:1.2,material:'ABS'},
  run(p){const f=pickFace(need(p,'point'),p.body,p.tol);if(!f.f.planar)throw new Error('スナップフィットを付けるのは平らな面だけ');
    const b=f.b,N=f.f.normal.clone().normalize(),P=vec(p.point),P0=P.clone().addScaledVector(N,-P.clone().sub(f.f.center).dot(N));
    const L=num(p.armLength,NaN),W=num(p.armWidth,NaN),h=num(p.armThickness,NaN),H=num(p.hookHeight,NaN),D=num(p.hookDepth,NaN),la=num(p.leadAngle,30),ra=num(p.returnAngle,0);
    if(!(L>0&&W>0&&h>0&&H>0&&D>0))throw new Error('armLength・armWidth・armThickness・hookHeight・hookDepth は正の数');if(!(H<L))throw new Error('hookHeight はアーム長より小さく');if(!(la>=0&&la<90))throw new Error('leadAngle は 0 以上 90 未満');if(!(ra>=0&&ra<60))throw new Error('returnAngle は 0〜60');
    let dir=p.dir?vec(p.dir):new THREE.Vector3().fromArray(holeFrame(P0,N).u);dir.addScaledVector(N,-dir.dot(N));if(dir.length()<1e-6)throw new Error('dir が面に垂直（面に平行な向きを）');dir.normalize();
    const zb=L-H,z2=zb+D*Math.tan(ra*Math.PI/180),z3=L-D*Math.tan(la*Math.PI/180);if(!(z3>=z2-1e-9))throw new Error('かぎの斜面が長すぎて、先端が成り立たない（leadAngle を大きく、returnAngle を小さく、hookDepth を小さく）');
    const ov=0.5,at=(s,z)=>P0.clone().addScaledVector(dir,s).addScaledVector(N,z),tg=N.clone().cross(dir).normalize();
    const pts=[at(0,-ov),at(h,-ov),at(h,zb),at(h+D,z2)];if(z3>z2+1e-9)pts.push(at(h+D,z3));pts.push(at(h,L),at(0,L));
    const sk=plPolySk(P0,tg,dir,pts,'スナップフィット');const tool=plExtrude(sk,W,true,'スナップフィット');
    const v0=massProps(b).volume,nb=wOp('union',b,tool,{snap:{armLength:L,armWidth:W,armThickness:h,hookHeight:H,hookDepth:D,leadAngle:la,returnAngle:ra,material:p.material||null}}),v1=massProps(nb).volume;
    if(typeof occtShapeCount==='function'&&occtShapeCount(nb.occtShape,OCCT.TopAbs_ShapeEnum.TopAbs_SOLID)!==1)throw new Error('アームが体につながらず、離れた塊になった');
    const y=p.deflection!==undefined?+p.deflection:D,eps=1.5*h*y/(L*L)*100,mat=p.material?String(p.material).toUpperCase():null;let allow=p.allowable_pct!==undefined?+p.allowable_pct:null;
    if(allow===null&&mat){if(SNAP_MAT[mat]===undefined)throw new Error('material は '+Object.keys(SNAP_MAT).join('/')+'（または allowable_pct）');allow=SNAP_MAT[mat];}
    const warnings=[];if(allow!==null){if(eps>allow)warnings.push('根元のひずみ '+round(eps,3)+'% が許容 '+allow+'% を超える。アームを長く（ひずみは長さの2乗に反比例）・薄く、かぎを小さくする');else if(eps>0.8*allow)warnings.push('根元のひずみが許容の80%を超える。余裕が少ない');}
    const hookArea=D*(H+(z3-z2))/2;
    return{body:nb.name,armLength:L,armWidth:W,armThickness:h,hookHeight:H,hookDepth:D,leadAngle:la,returnAngle:ra,dir:dir.toArray().map(x=>round(x,4)),
      strain_pct:round(eps,4),allowable_pct:allow,margin_pct:allow!==null?round(allow-eps,4):null,ratio:allow!==null?round(eps/allow,4):null,material:mat,deflection_mm:y,
      theory_added_mm3:round((h*L+hookArea)*W,3),added_mm3:round(v1-v0,3),volume_mm3:round(v1,3),warnings,ok:warnings.length===0,note:'ひずみは片持ち梁の一次近似（断面が一定の梁）。かぎの根元の応力集中・温度・クリープは入っていない'};}});
reg({id:'snap.materials',group:'feature',readonly:true,summary:'スナップフィットの許容ひずみ（%）の目安表。材料・温度・繰り返し回数で変わるので、目安として使う',params:{},example:{},
  run(){return{materials:Object.entries(SNAP_MAT).map(([k,v])=>({material:k,allowable_pct:v})),formula:'ε[%] = 100×1.5·h·y/L²（h=アーム厚, y=たわみ, L=アーム長）'};}});
// ---- 成形チェック（読み取りだけ）---------------------------------------------------------------------------
function mdFaces(b){ensureBodyCadDetails(b);b.mesh.updateMatrixWorld(true);const g=b.mesh.geometry,pos=g.attributes.position,idx=g.index,fm=g.userData&&g.userData.occtFaceIndices,M=b.mesh.matrixWorld;if(!fm)throw new Error('B-rep の体でない');
  const nT=idx?idx.count/3:pos.count/3,get=k=>new THREE.Vector3().fromBufferAttribute(pos,idx?idx.getX(k):k).applyMatrix4(M),faces=new Map(),all=[];
  for(let t=0;t<nT;t++){const a=get(3*t),c=get(3*t+1),d=get(3*t+2),n=c.clone().sub(a).cross(d.clone().sub(a)),ar=n.length()/2;if(ar<1e-12)continue;const tr={a,b:c,c:d,n:n.normalize(),ar,m:fm[t]};all.push(tr);let F=faces.get(tr.m);if(!F){F={m:tr.m,tris:[],area:0,nsum:new THREE.Vector3(),mn:new THREE.Vector3(1e18,1e18,1e18),mx:new THREE.Vector3(-1e18,-1e18,-1e18)};faces.set(tr.m,F);}
    F.tris.push(tr);F.area+=ar;F.nsum.addScaledVector(tr.n,ar);for(const w of[a,c,d]){F.mn.min(w);F.mx.max(w);}}
  return{faces:[...faces.values()],all};}
reg({id:'inspect.moldability',group:'inspect',readonly:true,summary:'成形チェック（射出成形の基本・読み取りだけ）。pull=型の抜き方向。①抜き勾配: 抜き方向に平行に近い壁で、勾配が minDraft（既定1°）未満の面を数える ②肉厚: 向かい合う平行な平面の距離の最小・最大・比（maxRatio 既定1.25を超えると不均一） ③アンダーカット（簡易）: 面の外側から抜き方向（と逆向き。sides:1 なら抜き方向だけ）へ光線を飛ばし、どちらも体に遮られる面。型の割り方（分割線）は考えない簡易版',
  params:{body:'体(省略=最後)',pull:'[x,y,z] 抜き方向(既定 [0,1,0])',minDraft:'最小勾配° (既定1)',maxRatio:'肉厚の最大/最小の許容(既定1.25)',sides:'2=上下2つの型(既定) / 1=抜き方向の片側だけ'},example:{body:0,pull:[0,1,0],minDraft:1},
  run(p){const b=bodyOf(p.body);needBrep(b);const pull=p.pull?vec(p.pull).normalize():new THREE.Vector3(0,1,0),minD=num(p.minDraft,1),maxRatio=num(p.maxRatio,1.25),sides=Math.floor(num(p.sides,2));if(!(minD>=0&&minD<45))throw new Error('minDraft は 0〜45');if(![1,2].includes(sides))throw new Error('sides は 1 か 2');
    const{faces,all}=mdFaces(b),D=180/Math.PI,r3=v=>v.toArray().map(x=>round(x,2)),info=F=>({center:r3(F.mn.clone().add(F.mx).multiplyScalar(0.5)),normal:r3(F.nsum.clone().normalize()),area_mm2:round(F.area,2)});
    // ① 抜き勾配
    const bad=[];let pos=0,neg=0;
    for(const F of faces){const th=F.tris.map(t=>Math.asin(Math.max(-1,Math.min(1,t.n.dot(pull))))*D),mx=Math.max(...th.map(Math.abs)),avg=Math.asin(Math.max(-1,Math.min(1,F.nsum.clone().normalize().dot(pull))))*D;
      const planar=F.nsum.length()/F.area>0.9999;const lack=planar?Math.abs(avg)<minD-1e-9:mx<minD-1e-9;
      if(lack)bad.push(Object.assign(info(F),{draft_deg:round(planar?avg:th[0],3)}));else if(Math.abs(avg)<45&&Math.abs(avg)>=minD){if(avg>0)pos++;else neg++;}}
    // ② 肉厚（軸に平行な平面どうし。向かい合って重なり、距離が重なり幅以下のものだけを壁とみなす）
    const pl=[];for(const F of faces){const n=F.nsum.clone().normalize();if(F.nsum.length()/F.area<0.9999)continue;const ax=['x','y','z'].findIndex(k=>Math.abs(n[k])>0.9999);if(ax<0)continue;pl.push({F,ax,s:n.getComponent(ax)>0?1:-1,c:F.mn.getComponent(ax),lo:[(ax+1)%3,(ax+2)%3].map(k=>F.mn.getComponent(k)),hi:[(ax+1)%3,(ax+2)%3].map(k=>F.mx.getComponent(k))});}
    const per=new Map();let tmin=null,tmax=null;
    for(const A of pl)for(const B of pl){if(A===B||A.ax!==B.ax||A.s===B.s)continue;const dd=(B.c-A.c)*A.s;if(!(dd<-1e-6))continue;const d=-dd,ov=[0,1].map(i=>Math.min(A.hi[i],B.hi[i])-Math.max(A.lo[i],B.lo[i]));if(ov[0]<=1e-6||ov[1]<=1e-6||d>Math.min(ov[0],ov[1])+1e-6)continue;
      if(!per.has(A)||d<per.get(A))per.set(A,d);}
    for(const d of per.values()){if(tmin===null||d<tmin)tmin=d;if(tmax===null||d>tmax)tmax=d;}
    const thick=tmin===null?null:{min_mm:round(tmin,4),max_mm:round(tmax,4),ratio:round(tmax/tmin,4),maxRatio,uniform:tmax/tmin<=maxRatio+1e-9,faces:per.size};
    // ③ アンダーカット（簡易）
    const hit=(o,d)=>{const ray=new THREE.Ray(o,d),tg=new THREE.Vector3();for(const t of all){const r=ray.intersectTriangle(t.a,t.b,t.c,false,tg);if(r&&r.distanceTo(o)>1e-4)return true;}return false;};
    const spf=all.length>20000?1:3,under=[];
    for(const F of faces){const s=F.tris.slice().sort((x,y)=>y.ar-x.ar).slice(0,spf);let flag=false;
      for(const t of s){const o=t.a.clone().add(t.b).add(t.c).multiplyScalar(1/3).addScaledVector(t.n,0.01),dirs=(sides===1?[pull]:[pull,pull.clone().negate()]).filter(d=>t.n.dot(d)>=-1e-6);
        if(!dirs.length||dirs.every(d=>hit(o,d))){flag=true;break;}}
      if(flag)under.push(info(F));}
    const ok=bad.length===0&&(!thick||thick.uniform)&&under.length===0;
    return{body:b.name,pull:pull.toArray().map(x=>round(x,4)),minDraft:minD,sides,faces:faces.length,
      draft:{insufficient_count:bad.length,insufficient:bad.slice(0,40),positive:pos,negative:neg},thickness:thick,
      undercut:{count:under.length,faces:under.slice(0,40),method:'各面の三角形（最大'+spf+'つ）の外側から ±pull へ光線を飛ばし、遮られる面を数える（sides:'+sides+'）。分割線の位置は考えない簡易版'},ok};}});
reg({id:'sketch.offset',group:'sketch',summary:'スケッチの図形をオフセット（平行にコピー）して、新しい図形として足す。shape=図形の番号、distance=距離、side: 閉じた図形は in/out、開いた線は left/right（進行方向から見て）。折れ線の角は延長線の交点、鋭すぎる角は面取り。内側へ大きくずらして形がつぶれるなら断る',
  params:{sketch:'スケッチid(省略=最後)',shape:'図形の番号(0始まり)',distance:'mm',side:'in|out|left|right',construction:'true で補助線として足す'},example:{shape:0,distance:3,side:'out'},
  run(p){const sk=skOf(p);const i=Math.floor(num(p.shape,NaN));const sh=sk.shapes[i];if(!sh)throw new Error('図形['+p.shape+']が無い（0〜'+(sk.shapes.length-1)+'）');if(!window.CK_SKOP)throw new Error('CK_SKOP が無い');
    const r=window.CK_SKOP.offsetShape(sh,num(p.distance,NaN),String(need(p,'side')),skopOpts());if(r.error)throw new Error(r.error);if(p.construction)r.shape.construction=true;
    sk.shapes=sk.shapes.concat([r.shape]);rebuildSketchLines(sk);replayOps();return{shape:sk.shapes.length-1,type:r.shape.type};}});
reg({id:'sketch.construction',group:'sketch',summary:'図形を補助線にする／実線に戻す。補助線は点線で、押し出し・ロフト・スイープの輪郭に入らない（位置決めや、トリム・拘束の相手に使える）',
  params:{sketch:'スケッチid(省略=最後)',shape:'図形の番号',on:'true=補助線（既定）/ false=実線'},example:{shape:1,on:true},
  run(p){const sk=skOf(p);const i=Math.floor(num(p.shape,NaN));const sh=sk.shapes[i];if(!sh)throw new Error('図形['+p.shape+']が無い（0〜'+(sk.shapes.length-1)+'）');
    if(p.on===false)delete sh.construction;else sh.construction=true;rebuildSketchLines(sk);replayOps();return{shape:i,construction:!!sh.construction};}});
reg({id:'parameters.list',group:'parameters',readonly:true,summary:'名前つきパラメータの一覧',params:{},example:{},
  run(){return{parameters:Object.fromEntries(Object.entries(modelParameters).map(([k,v])=>[k,{value:v.value,unit:v.unit,expr:v.expr||null}])),bound:sketches.filter(s=>s.shapeRefs&&s.shapeRefs.length).map(s=>({sketch:s.id,refs:s.shapeRefs}))};}});
// ---- パラメトリック命令（段階2） --------------------------------------------------
reg({id:'parameters.define',group:'parameters',summary:'名前つきパラメータを作る/変える。value は数、または式（"W/2 - wall"）。式は他のパラメータの名前を使える。循環は拒否',
  params:{name:'英字で始まる名前',value:'数 または 式の文字列',unit:'mm|deg|count|ratio',rebuild:'bool(既定 true: 作り直す)'},example:{name:'half',value:'W/2'},
  run(p){const name=String(need(p,'name'));if(!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name))throw new Error('名前は英字で始まる英数字');
    const old=modelParameters[name];const isExpr=typeof p.value==='string'&&p.value.trim()!==''&&!Number.isFinite(+p.value);
    const unit=PARAM_UNITS.has(p.unit)?p.unit:(old?.unit||'mm');
    modelParameters[name]=isExpr?{value:old?.value??0,unit,expr:p.value.trim()}:{value:num(p.value,NaN),unit};
    if(!isExpr&&!Number.isFinite(modelParameters[name].value)){if(old)modelParameters[name]=old;else delete modelParameters[name];throw new Error('value は数か式');}
    try{const vals=recomputeParams();applyParamValues(vals);}catch(e){if(old)modelParameters[name]=old;else delete modelParameters[name];throw e;}
    if(p.rebuild!==false)regenerateParametric();refreshParameterList();
    return{name,value:modelParameters[name].value,expr:modelParameters[name].expr||null,unit};}});
reg({id:'parameters.bind',group:'parameters',summary:'スケッチ図形の寸法を、パラメータか式に結ぶ。以後パラメータを変えると図形が追従する。key: 矩形 w/h/x/y、円 r/cx/cy',
  params:{sketch:'スケッチid(省略=最後)',shape:'図形の番号(0始まり)',key:'w|h|x|y|r|cx|cy',expr:'式 例 "W/2 - wall"'},example:{shape:0,key:'w',expr:'W'},
  run(p){const sk=p.sketch!==undefined?sketches.find(s=>s.id===p.sketch):sketches[sketches.length-1];if(!sk)throw new Error('スケッチが無い');
    const si=num(p.shape,0);const sh=sk.shapes[si];if(!sh)throw new Error('図形['+si+']が無い（0〜'+(sk.shapes.length-1)+'）');
    const key=need(p,'key');if(!(key in sh))throw new Error('図形['+si+']('+sh.type+')に「'+key+'」は無い。あるのは '+Object.keys(sh).filter(k=>k!=='type').join('/'));
    const expr=need(p,'expr');const vals=recomputeParams();
    const scope={};for(const k of Object.keys(vals))scope[k]=()=>vals[k];
    const v=typeof expr==='number'?expr:window.CK_SM.evalExpr(String(expr),scope);if(!Number.isFinite(v))throw new Error('式が数にならない');
    sk.shapeRefs=(sk.shapeRefs||[]).filter(r=>!(r.shape===si&&r.key===key));sk.shapeRefs.push({shape:si,key,expr});
    sh[key]=v;rebuildSketchLines(sk);replayOps();
    return{sketch:sk.id,shape:si,key,expr,value:round(v)};}});
reg({id:'parameters.bind_op',group:'parameters',summary:'履歴の操作の数値（押し出しの深さなど）を、パラメータに結ぶ。op は履歴の番号（inspect.history）',
  params:{op:'履歴の番号(0始まり)',key:'depth など',param:'パラメータ名'},example:{op:1,key:'depth',param:'thick'},
  run(p){const o=ops[num(p.op,-1)];if(!o)throw new Error('履歴['+p.op+']が無い');const key=need(p,'key'),name=need(p,'param');const par=modelParameters[name];if(!par)throw new Error('パラメータ「'+name+'」が無い');
    if(!(key in o))throw new Error('操作('+o.type+')に「'+key+'」は無い。あるのは '+Object.keys(o).join('/'));
    if(par.unit!==parameterUnitForField(o,key))throw new Error('単位が合わない（'+key+' は '+parameterUnitForField(o,key)+'、パラメータは '+par.unit+'）');
    o.paramRefs={...(o.paramRefs||{}),[key]:name};replayOps();return{op:p.op,key,param:name,value:par.value};}});
// ---- パラメータの依存グラフ・使用箇所（2026-12-18 第4波）。読み取りだけ。値も履歴も変えない -------------------------------
// 依存 = 式の中の名前（A の式が B を参照 → A は B に依存）。使用箇所 = 履歴の操作（op.paramRefs）・スケッチ図形の寸法（sk.shapeRefs の式）・
// スケッチの寸法拘束（c.expr の式）・構成（modelConfigs の params のキーと値の式）。板金・溶接の入力はパラメータ参照の仕組みが別なので、ここでは見つけない。
const PG_WORDS=new Set(['sin','cos','tan','asin','acos','atan','sqrt','abs','min','max','round','floor','ceil','pi','deg']);
function pgNames(expr){ // 式から名前を取り出す。{refs:[名前], fns:[関数名]}（数・関数・pi・deg は除く）
  const s=String(expr).replace(/(?<![A-Za-z0-9_\u3040-\u30ff\u4e00-\u9fff])(\d+\.?\d*|\.\d+)(e[+-]?\d+)?(deg|°)?/gi,' ');const refs=[],re=/[A-Za-z_\u3040-\u30ff\u4e00-\u9fff][A-Za-z0-9_\u3040-\u30ff\u4e00-\u9fff]*/g;let m;
  while((m=re.exec(s))){const nm=m[0];const rest=s.slice(re.lastIndex).trimStart();if(rest[0]==='(')continue;if(PG_WORDS.has(nm)&&!modelParameters[nm])continue;if(!refs.includes(nm))refs.push(nm);}
  return refs;}
function pgOpLabel(i){const o=ops[i];let t='';try{t=opTitle(o,i);}catch(_){}return t||((i+1)+'. '+(o.label||o.type));}
function paramGraph(){
  const pnames=Object.keys(modelParameters);const nodes=[],edges=[],unresolved=[],useNodes=new Map();
  for(const n of pnames){const p=modelParameters[n];nodes.push({id:'p:'+n,kind:'param',name:n,value:p.value,unit:p.unit,expr:(typeof p.expr==='string'&&p.expr)?p.expr:null});}
  const deps=Object.fromEntries(pnames.map(n=>[n,[]]));
  for(const n of pnames){const p=modelParameters[n];if(typeof p.expr==='string'&&p.expr.trim()){for(const r of pgNames(p.expr)){if(modelParameters[r]){deps[n].push(r);edges.push({from:'p:'+r,to:'p:'+n,kind:'param-param'});}else unresolved.push({in:'パラメータ '+n,expr:p.expr,name:r});}}}
  const addUse=(id,kind,label,extra)=>{if(!useNodes.has(id)){const u=Object.assign({id,kind,label},extra||{});useNodes.set(id,u);nodes.push(u);}return id;};
  const link=(pn,uid,role)=>{edges.push({from:'p:'+pn,to:uid,kind:'param-use',role});};
  const scanExpr=(expr,where,uid)=>{for(const r of pgNames(expr)){if(modelParameters[r])link(r,uid,'式');else unresolved.push({in:where,expr:String(expr),name:r});}};
  ops.forEach((o,i)=>{if(!o.paramRefs)return;for(const[key,name]of Object.entries(o.paramRefs)){
    if(!modelParameters[name]){unresolved.push({in:'操作 '+(i+1)+' の '+key,expr:name,name});continue;}
    link(name,addUse('u:op:'+i,'op',pgOpLabel(i),{index:i,type:o.type}),key);}});
  for(const sk of sketches){
    (sk.shapeRefs||[]).forEach((r,k)=>{if(typeof r.expr==='number')return;const uid=addUse('u:dim:'+sk.id+':'+r.shape+':'+r.key,'sketchDim','スケッチ'+sk.id+' 図形'+r.shape+'.'+r.key,{sketch:sk.id,shape:r.shape,key:r.key,expr:String(r.expr)});scanExpr(r.expr,'スケッチ'+sk.id+' 図形'+r.shape+'.'+r.key,uid);});
    (sk.constraints||[]).forEach((c,k)=>{if(typeof c.expr!=='string'||!c.expr.trim())return;const uid=addUse('u:con:'+sk.id+':'+k,'constraint','スケッチ'+sk.id+' 拘束'+k+'('+c.type+')',{sketch:sk.id,index:k,type:c.type,expr:c.expr});scanExpr(c.expr,'スケッチ'+sk.id+' 拘束'+k,uid);});}
  for(const c of (typeof modelConfigs!=='undefined'?modelConfigs:[])){const uid=addUse('u:cfg:'+c.name,'config','構成 '+c.name,{name:c.name});
    for(const[k,v]of Object.entries(c.params||{})){if(modelParameters[k])link(k,uid,'設定');else unresolved.push({in:'構成 '+c.name,expr:String(v),name:k});if(typeof v==='string'&&Number.isNaN(+v))scanExpr(v,'構成 '+c.name+' の '+k,uid);}}
  // 重複する線をまとめる
  const seen=new Set(),E=[];for(const e of edges){const k=e.from+'>'+e.to+'|'+(e.role||'');if(seen.has(k))continue;seen.add(k);E.push(e);}
  // 層（評価順）と循環
  const depth={},state={};const cycles=[];
  const visit=(n,stack)=>{if(state[n]===2)return depth[n];if(state[n]===1){cycles.push(stack.slice(stack.indexOf(n)).concat(n));return 0;}state[n]=1;stack.push(n);let d=0;for(const r of deps[n])d=Math.max(d,1+visit(r,stack));stack.pop();state[n]=2;depth[n]=d;return d;};
  for(const n of pnames)visit(n,[]);
  const layers=[];for(const n of pnames){(layers[depth[n]]=layers[depth[n]]||[]).push(n);}
  for(const nd of nodes)if(nd.kind==='param')nd.layer=depth[nd.name];
  const used=new Set();for(const e of E){used.add(e.from);}
  const orphans=pnames.filter(n=>!used.has('p:'+n));
  return{nodes,edges:E,layers:layers.map(l=>l||[]),orphans,unresolved,cycles,deps};}
function pgClosure(g,start,dir){ // dir 'down'=start に依存するもの / 'up'=start が依存するもの（パラメータだけ）
  const adj={};for(const e of g.edges){if(e.kind!=='param-param')continue;const a=e.from.slice(2),b=e.to.slice(2);const[k,v]=dir==='down'?[a,b]:[b,a];(adj[k]=adj[k]||[]).push(v);}
  const out=[],seen=new Set([start]),q=[start];while(q.length){const x=q.shift();for(const y of adj[x]||[])if(!seen.has(y)){seen.add(y);out.push(y);q.push(y);}}return out;}
function pgUsesOf(g,names){const set=new Set(names);return g.nodes.filter(n=>n.kind!=='param'&&g.edges.some(e=>e.kind==='param-use'&&e.to===n.id&&set.has(e.from.slice(2))));}
function pgSvg(g,focus){
  let nodes=g.nodes,edges=g.edges;
  if(focus){const up=pgClosure(g,focus,'up'),down=pgClosure(g,focus,'down');const ps=new Set([focus,...up,...down]);const us=new Set(pgUsesOf(g,[...ps]).map(u=>u.id));
    nodes=nodes.filter(n=>n.kind==='param'?ps.has(n.name):us.has(n.id));const ids=new Set(nodes.map(n=>n.id));edges=edges.filter(e=>ids.has(e.from)&&ids.has(e.to));}
  const pcol={};const maxL=Math.max(-1,...nodes.filter(n=>n.kind==='param').map(n=>n.layer));
  const cols=[];for(let l=0;l<=maxL;l++)cols.push(nodes.filter(n=>n.kind==='param'&&n.layer===l));cols.push(nodes.filter(n=>n.kind!=='param'));
  const CW=170,RH=34,PAD=24;const pos={};let H=0;
  cols.forEach((c,ci)=>{c.forEach((n,ri)=>{pos[n.id]={x:PAD+ci*CW+60,y:PAD+ri*RH+14};});H=Math.max(H,c.length);});
  const W=PAD*2+cols.length*CW,Hh=PAD*2+H*RH+10;const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  let s='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+W+' '+Hh+'" width="'+W+'" height="'+Hh+'" font-family="sans-serif" font-size="11">';
  s+='<g id="edges">'+edges.map(e=>{const a=pos[e.from],b=pos[e.to];return'<line data-from="'+esc(e.from)+'" data-to="'+esc(e.to)+'" x1="'+(a.x+(e.from[0]==='p'?14:0))+'" y1="'+a.y+'" x2="'+(b.x-(e.to[0]==='p'?14:50))+'" y2="'+b.y+'" stroke="'+(e.kind==='param-param'?'#4a90d9':'#999')+'" stroke-width="1"/>';}).join('')+'</g>';
  s+='<g id="nodes">'+nodes.map(n=>{const p=pos[n.id];if(n.kind==='param')return'<g class="node param" data-id="'+esc(n.id)+'"><circle cx="'+p.x+'" cy="'+p.y+'" r="14" fill="#e8f1fb" stroke="#4a90d9"/><text x="'+p.x+'" y="'+(p.y+4)+'" text-anchor="middle">'+esc(n.name.slice(0,3))+'</text><title>'+esc(n.name+' = '+(n.expr||n.value))+'</title><text x="'+p.x+'" y="'+(p.y-18)+'" text-anchor="middle" fill="#333">'+esc(n.name)+'</text></g>';
    return'<g class="node use" data-id="'+esc(n.id)+'"><rect x="'+(p.x-50)+'" y="'+(p.y-11)+'" width="130" height="22" fill="#fff7e6" stroke="#d9a441"/><text x="'+(p.x-45)+'" y="'+(p.y+4)+'">'+esc(String(n.label).slice(0,20))+'</text><title>'+esc(n.label)+'</title></g>';}).join('')+'</g></svg>';
  return{svg:s,nodes:nodes.length,edges:edges.length};}
reg({id:'param.graph',group:'parameters',readonly:true,summary:'パラメータの依存グラフ（読み取りだけ）。ノード=パラメータ（名前・値・式・層）と使用箇所（履歴の操作 op・スケッチ図形の寸法 sketchDim・寸法拘束 constraint・構成 config）。線=パラメータ→パラメータ（A の式が B を参照 → B から A へ）とパラメータ→使用箇所。層=評価順（依存の浅い順）、孤立=どこからも使われないパラメータ、未解決=式が知らない名前を参照、循環。format:"svg" で層ごとに並べた図（丸=パラメータ、四角=使用箇所）の文字列も返す。focus にパラメータ名を渡すと、その前後だけの図にする',
  params:{format:'json(既定)|svg',focus:'パラメータ名（svg を、その前後だけに絞る）'},example:{format:'svg'},
  run(p){const t0=performance.now();const g=paramGraph();const fmt=p.format===undefined?'json':String(p.format);if(!['json','svg'].includes(fmt))throw new Error('format は json|svg');
    if(p.focus!==undefined&&!modelParameters[p.focus])throw new Error('パラメータ「'+p.focus+'」が無い。いまのパラメータ: '+Object.keys(modelParameters).join(', '));
    const out={nodes:g.nodes,edges:g.edges,layers:g.layers,orphans:g.orphans,unresolved:g.unresolved,cycles:g.cycles,counts:{params:Object.keys(modelParameters).length,uses:g.nodes.filter(n=>n.kind!=='param').length,edges:g.edges.length,paramEdges:g.edges.filter(e=>e.kind==='param-param').length,useEdges:g.edges.filter(e=>e.kind==='param-use').length},
      note:'見つかる使用箇所: 操作のパラメータ参照・スケッチ図形の式・寸法拘束の式・構成。板金・溶接の入力のパラメータ参照は含まない'};
    if(fmt==='svg'){const r=pgSvg(g,p.focus);out.svg=r.svg;out.svgNodes=r.nodes;out.svgEdges=r.edges;}
    out.ms=round(performance.now()-t0,1);return out;}});
reg({id:'param.usage',group:'parameters',readonly:true,summary:'パラメータ1つの使われ方。depends_on=この式が参照するパラメータ（直接）、depends_on_all=間接も含む、dependents=この値を式で使うパラメータ（直接）、dependents_all=間接も含む、used_by=直接使う操作・寸法・拘束・構成、used_by_all=間接（dependents_all 経由）も含む',
  params:{name:'パラメータ名'},example:{name:'W'},
  run(p){const name=String(need(p,'name'));if(!modelParameters[name])throw new Error('パラメータ「'+name+'」が無い。いまのパラメータ: '+Object.keys(modelParameters).join(', '));
    const g=paramGraph();const direct=g.edges.filter(e=>e.kind==='param-param');const dep=direct.filter(e=>e.to==='p:'+name).map(e=>e.from.slice(2)),dnt=direct.filter(e=>e.from==='p:'+name).map(e=>e.to.slice(2));
    const all=pgClosure(g,name,'down'),upAll=pgClosure(g,name,'up');const slim=u=>({id:u.id,kind:u.kind,label:u.label,index:u.index,sketch:u.sketch});
    return{name,value:modelParameters[name].value,expr:modelParameters[name].expr||null,depends_on:dep,depends_on_all:upAll,dependents:dnt,dependents_all:all,used_by:pgUsesOf(g,[name]).map(slim),used_by_all:pgUsesOf(g,[name,...all]).map(slim),orphan:g.orphans.includes(name)};}});
reg({id:'param.impact',group:'parameters',readonly:true,summary:'パラメータの値を変えたら何が作り直されるか。実際には変えない（値も履歴も体もそのまま）。値を変えると再計算されるパラメータ、影響する履歴の操作（直接の参照・スケッチの寸法/拘束経由）、作り直しが始まる操作の番号、形が変わる体を返す',
  params:{name:'パラメータ名'},example:{name:'W'},
  run(p){const name=String(need(p,'name'));if(!modelParameters[name])throw new Error('パラメータ「'+name+'」が無い');
    const g=paramGraph();const down=pgClosure(g,name,'down');const uses=pgUsesOf(g,[name,...down]);
    const opIdx=new Set(),sk=new Set(),cfgs=[];
    for(const u of uses){if(u.kind==='op')opIdx.add(u.index);else if(u.kind==='sketchDim'||u.kind==='constraint')sk.add(u.sketch);else if(u.kind==='config')cfgs.push(u.name);}
    const viaSketch=[];ops.forEach((o,i)=>{if(o.sketchId!==undefined&&sk.has(o.sketchId)){viaSketch.push(i);opIdx.add(i);}});
    const list=[...opIdx].sort((a,b)=>a-b);const bs=bodies.map((b,i)=>({i,name:b.name,hit:(b.sourceOps||[]).some(o=>opIdx.has(ops.indexOf(o)))||(b.sourceSketchIds||[]).some(id=>sk.has(id))})).filter(x=>x.hit);
    return{name,recomputed_params:down,ops:list.map(i=>({index:i,label:pgOpLabel(i),via:viaSketch.includes(i)&&!(ops[i].paramRefs&&Object.values(ops[i].paramRefs).some(n=>n===name||down.includes(n)))?'sketch':'param'})),
      sketches:[...sk],configs:cfgs,rebuild_from_op:list.length?list[0]:null,bodies:bs.map(x=>({index:x.i,name:x.name})),changed:false,note:'履歴は先頭から作り直されるので、影響する最初の操作より後ろの体も作り直される（形が変わるとは限らない）。ここでは何も変えていない'};}});
reg({id:'parameters.sweep',group:'parameters',readonly:true,summary:'パラメータを振って全体を作り直し、成否・体積・外形・面数を表で返す（どこで壊れるか）。終わると元の値と形に戻す',
  params:{param:'名前',values:'[数,...] 最大20点',from:'(values の代わり)',to:'',steps:'点数(既定7)'},example:{param:'wall',values:[1,2,3,4]},
  async run(p){const name=need(p,'param');if(!modelParameters[name])throw new Error('パラメータ「'+name+'」が無い');
    let vals=p.values;if(!Array.isArray(vals)){const a=num(p.from,NaN),b=num(p.to,NaN),n=Math.max(2,Math.min(20,num(p.steps,7)));if(!Number.isFinite(a)||!Number.isFinite(b))throw new Error('values か from/to が要る');vals=Array.from({length:n},(_,i)=>+(a+(b-a)*i/(n-1)).toFixed(4));}
    if(vals.length>20)throw new Error('点は20まで');
    const orig={},origExpr={};for(const [k,v] of Object.entries(modelParameters)){orig[k]=v.value;origExpr[k]=v.expr;}
    const rows=[];let base=null;
    try{
      try{regenerateParametric();base=modelFingerprint();}catch(e){}
      for(const v of vals){
        const row={param:name,value:v};
        try{regenerateParametric({[name]:v});const f=modelFingerprint();
          Object.assign(row,{ok:f.skipped===0,volume_cm3:round(f.volume_cm3,2),size:f.bodies[0]&&f.bodies[0].size,faces:f.bodies[0]&&f.bodies[0].faces,bodies:f.bodies.length,skipped:f.skipped});
          if(f.skipped)row.error=f.skipped+'個の操作が失敗でスキップされた';
          if(base)row.dVolume=round(f.volume_cm3-base.volume_cm3,2);
        }catch(e){row.ok=false;row.error=String(e.message||e);}
        rows.push(row);
      }
    }finally{
      for(const [k,v] of Object.entries(modelParameters)){v.value=orig[k];if(origExpr[k]!==undefined)v.expr=origExpr[k];}
      try{regenerateParametric();}catch(_){replayOps();}refreshParameterList();
    }
    return{param:name,baseline:base,rows,restored:true};}});
reg({id:'sketch.pattern',group:'sketch',summary:'スケッチの図形をパターンコピーする。kind=linear は (dx,dy) ずつずらして count 個（元を含む）、kind=circular は (cx,cy) まわりに count 個を angle 度（360=等分、それ以外は最初〜最後がその角度）に並べる。shapes は図形の番号の配列。矩形の回転コピーは多角形になる。コピーは拘束なしの自由な図形',
  params:{sketch:'スケッチid(省略=最後)',shapes:'[図形の番号,...]',kind:'linear|circular',count:'個数 2〜200（元の図形を含む）',dx:'linear: 1つ分のずれ u mm',dy:'linear: 1つ分のずれ v mm',cx:'circular: 中心 u',cy:'circular: 中心 v',angle:'circular: 全体の角度(既定360)'},
  example:{shapes:[1],kind:'circular',cx:0,cy:0,count:6},
  run(p){const sk=skOf(p);if(!window.CK_SKOP)throw new Error('CK_SKOP が無い');const idxs=(Array.isArray(p.shapes)?p.shapes:[p.shape]).map(x=>Math.floor(num(x,NaN)));
    const r=window.CK_SKOP.patternShapes(sk,idxs,{kind:String(need(p,'kind')),count:need(p,'count'),dx:p.dx,dy:p.dy,cx:p.cx,cy:p.cy,angle:p.angle},skopOpts());if(r.error)throw new Error(r.error);
    sk.shapes=r.shapes;rebuildSketchLines(sk);replayOps();return{added:r.added,firstNewShape:r.first,shapes:sk.shapes.length,message:r.message};}});
reg({id:'sketch.tangentArc',group:'sketch',summary:'接線円弧: 開いた線か円弧の端に、なめらかにつながる円弧を足す。at=[u,v] は端の近く、to=[u,v] は円弧の終点。半径は自動（端の向きに接して to を通る円）。端の向きの延長線上の点は断る。続けて、できた円弧の終端から次の接線円弧もつなげられる',
  params:{sketch:'スケッチid(省略=最後)',at:'[u,v] つなぐ端の近く',to:'[u,v] 円弧の終点',R:'端までの許容mm(既定6)',construction:'true で補助線として足す'},example:{at:[20,0],to:[30,10]},
  run(p){const sk=skOf(p);if(!window.CK_SKOP)throw new Error('CK_SKOP が無い');const at=need(p,'at'),to=need(p,'to');if(!Array.isArray(at)||at.length!==2||!Array.isArray(to)||to.length!==2)throw new Error('at と to は [u,v]');
    const r=window.CK_SKOP.tangentArcAt(sk,at.map(Number),to.map(Number),Object.assign(skopOpts(),p.R?{R:+p.R}:{},p.construction?{construction:true}:{}));if(r.error)throw new Error(r.error);
    sk.shapes=r.shapes;rebuildSketchLines(sk);replayOps();return{shape:r.shape,from:r.from,end:r.end,radius_mm:r.radius,center:r.center,sweep_deg:r.sweepDeg,message:r.message};}});
reg({id:'sketch.import_dxf',group:'sketch',summary:'DXF の文字列をスケッチの図形として読み込む。LINE・LWPOLYLINE・POLYLINE・CIRCLE・ARC・ELLIPSE・SPLINE を読み、つながる線は1本の折れ線にまとめる（bulge は円弧）。TEXT・寸法・ハッチなどは読まない。単位は DXF のヘッダ（inch なら 25.4 倍）に従う。sketch を指定するとそのスケッチに足し、省略すると新しいスケッチを作る。DXF の XY がスケッチ面の (u,v) になる。DXF は draw 系の命令（drawing.section など）が書いたものも読める',
  params:{data:'DXF ファイルの中身の文字列',sketch:'足す先のスケッチid(省略=新しく作る)',plane:'新しいスケッチの面 floor|front|side(既定 front)',offset:'面からのずれ mm',scale:'倍率（省略=単位から mm へ）',layers:'["OUTLINE",...] 読む層（省略=全部）',merge:'false で線をつなげない（既定 true）',origin:'keep(既定)|min（図形の左下を原点に）',flipY:'bool 上下反転',name:'新しいスケッチの名前'},
  example:{data:'0\nSECTION\n2\nENTITIES\n0\nLINE\n...',plane:'front'},
  run(p){const data=need(p,'data');if(typeof data!=='string'||!data.includes('ENTITIES'))throw new Error('data は DXF ファイルの文字列（ENTITIES を含む）');if(!window.CK_DXF)throw new Error('CK_DXF が無い');
    const parsed=window.CK_DXF.parseDxf(data),r=window.CK_DXF.toShapes(parsed,{scale:p.scale,layers:p.layers,merge:p.merge!==false,origin:p.origin||'keep',flipY:!!p.flipY});r.units=parsed.units;
    if(!r.shapes.length)throw new Error('読める図形が無い（LINE/LWPOLYLINE/POLYLINE/CIRCLE/ARC/ELLIPSE/SPLINE）。読まずに飛ばしたもの: '+JSON.stringify(r.skipped||{}));
    let sk,created=false;
    if(p.sketch!==undefined){sk=sketches.find(s=>s.id===p.sketch);if(!sk)throw new Error('スケッチ '+p.sketch+' が無い');sk.shapes=sk.shapes.concat(r.shapes);rebuildSketchLines(sk);replayOps();}
    else{const pl=PLANE_NAMES[p.plane||'front'];if(!pl)throw new Error('plane は floor/front/side');sk=addSketchData(pl,num(p.offset,0),r.shapes);if(p.name)sk.name=p.name;created=true;}
    return{sketchId:sk.id,created,shapes:r.shapes.length,counts:r.counts,skipped:r.skipped,units:r.units||null,scale:r.scale,bbox_mm:r.bbox,warnings:r.warnings};}});
// ---- スケッチ・押し出しなど（履歴に積む） --------------------------------------
const PLANE_NAMES={floor:'floor',front:'front',side:'side',xz:'floor',xy:'front',yz:'side'};
reg({id:'sketch.create',group:'sketch',summary:'スケッチを作って図形を入れる。面は floor(XZ)/front(XY)/side(YZ)、または frame で任意の面。図形は rect/circle/poly/arc',
  params:{plane:'floor|front|side (省略=front)',offset:'面からのずれ mm',frame:'{origin:[x,y,z],n:[x,y,z],u:[x,y,z]} 任意の面',
    shapes:'[{type:"rect",x,y,w,h}|{type:"circle",cx,cy,r}|{type:"poly",pts:[[x,y],...],closed:true}]',name:'名前'},
  example:{plane:'front',shapes:[{type:'rect',x:-30,y:0,w:60,h:40},{type:'circle',cx:0,cy:20,r:8}]},
  run(p){const pl=PLANE_NAMES[p.plane||'front'];if(!pl&&!p.frame)throw new Error('plane は floor/front/side');
    const shapes=(p.shapes||[]).map(s=>{
      if(s.type==='rect'){['x','y','w','h'].forEach(k=>need(s,k));return{type:'rect',x:+s.x,y:+s.y,w:+s.w,h:+s.h};}
      if(s.type==='circle'){['cx','cy','r'].forEach(k=>need(s,k));return{type:'circle',cx:+s.cx,cy:+s.cy,r:+s.r};}
      if(s.type==='poly'){if(!Array.isArray(s.pts)||s.pts.length<2)throw new Error('poly は pts が2点以上');return{type:'poly',pts:s.pts.map(q=>[+q[0],+q[1]]),closed:s.closed!==false};}
      if(s.type==='ellipse'){['cx','cy','rx','ry'].forEach(k=>need(s,k));return{type:'ellipse',cx:+s.cx,cy:+s.cy,rx:+s.rx,ry:+s.ry};}
      if(s.type==='arc'){['p1','p2','p3'].forEach(k=>need(s,k));return{type:'arc',p1:s.p1.map(Number),p2:s.p2.map(Number),p3:s.p3.map(Number)};} // p1=始点 p2=通る点 p3=終点
      if(s.type==='spline'){if(!Array.isArray(s.pts)||s.pts.length<3)throw new Error('spline は pts が3点以上');return{type:'spline',pts:s.pts.map(q=>[+q[0],+q[1]]),closed:!!s.closed};}
      if(s.type==='polygon'){['cx','cy','r','n'].forEach(k=>need(s,k));const n=Math.round(+s.n);if(!(n>=3&&n<=256))throw new Error('polygon の n は 3〜256');const rot=(+s.rot||0)*Math.PI/180;
        return{type:'poly',closed:true,pts:Array.from({length:n},(_,i)=>{const a=rot+2*Math.PI*i/n;return[+(+s.cx+s.r*Math.cos(a)).toFixed(6),+(+s.cy+s.r*Math.sin(a)).toFixed(6)];})};} // 正多角形（r は外接円の半径）
      if(s.type==='slot'){['x1','y1','x2','y2','w'].forEach(k=>need(s,k));const dx=s.x2-s.x1,dy=s.y2-s.y1,L=Math.hypot(dx,dy),r=s.w/2;if(!(L>1e-9&&r>0))throw new Error('slot は2つの中心が離れていて w>0');
        const a0=Math.atan2(dy,dx),pts=[],N=24;for(let i=0;i<=N;i++){const a=a0-Math.PI/2+Math.PI*i/N;pts.push([s.x2+r*Math.cos(a),s.y2+r*Math.sin(a)]);}for(let i=0;i<=N;i++){const a=a0+Math.PI/2+Math.PI*i/N;pts.push([s.x1+r*Math.cos(a),s.y1+r*Math.sin(a)]);}
        return{type:'poly',closed:true,pts:pts.map(q=>[+q[0].toFixed(6),+q[1].toFixed(6)])};} // 長穴（2つの中心と幅 w。両端は半円）
      throw new Error('図形の type は rect/circle/ellipse/arc/spline/poly/polygon/slot');});
    if(!shapes.length)throw new Error('shapes が空');
    (p.shapes||[]).forEach((q,i)=>{if(q&&q.construction&&shapes[i])shapes[i].construction=true;}); // 補助線（押し出しの輪郭に入らない）
    const sk=addSketchData(pl||'front',num(p.offset,0),shapes);
    if(p.frame){sk.frame=p.frame;registerSketchFrame(sk);}
    if(p.name)sk.name=p.name;
    return{sketchId:sk.id,name:sk.name,shapes:shapes.length};}});
reg({id:'extrude',group:'feature',summary:'スケッチを押し出す。mode: new(新しい体)/union(結合)/cut(切り取り)。invert=逆向き、both=両側',
  params:{sketch:'スケッチid(省略=最後)',depth:'mm',mode:'new|union|cut',invert:'bool',both:'bool',label:'履歴の名前'},
  example:{depth:12,mode:'new'},
  run(p){const sk=p.sketch!==undefined?sketches.find(s=>s.id===p.sketch):sketches[sketches.length-1];if(!sk)throw new Error('スケッチが無い');
    const depth=num(p.depth,NaN);if(!(depth>0))throw new Error('depth は正の数（逆向きは invert:true）');
    const mode=p.mode||'new';if(!['new','union','cut'].includes(mode))throw new Error('mode は new/union/cut');
    if(!runOp({type:'extrude',sketchId:sk.id,depth,invert:!!p.invert,both:!!p.both,mode,label:p.label}))throw new Error('押し出せない（閉じた図形が無い？）');
    return{depth,mode};}});
reg({id:'revolve',group:'feature',summary:'スケッチを回転して体にする（deg 度）',params:{sketch:'スケッチid(省略=最後)',deg:'角度(既定360)'},example:{deg:360},
  run(p){const sk=p.sketch!==undefined?sketches.find(s=>s.id===p.sketch):sketches[sketches.length-1];if(!sk)throw new Error('スケッチが無い');
    if(!runOp({type:'revolve',sketchId:sk.id,deg:num(p.deg,360)}))throw new Error('回転できない');return{deg:num(p.deg,360)};}});
reg({id:'fillet',group:'feature',summary:'辺を点で指して丸める（半径 r mm）。points は辺の上か近くの点の配列',
  params:{points:'[[x,y,z],...]',r:'半径mm',body:'体(省略=全部から探す)',tol:'点から辺までの許容mm(省略=体の5%か2mmの大きい方。遠い点は失敗する)'},example:{points:[[30,0,12]],r:2},
  run(p){const pts=p.points||(p.point?[p.point]:null);if(!pts)throw new Error('points が要る');const r=num(p.r,NaN);if(!(r>0))throw new Error('r は正の数');
    const seeds=pts.map(q=>pickEdge(q,p.body,p.tol));const op={type:'edgeop',op:'fillet',edges:seeds.map(s=>edgeSig(s.b,s.c)),r};
    if(!runOp(op))throw new Error('丸められなかった。半径を小さくするか辺を減らす');
    return{edges:seeds.map(s=>({body:s.b.name,index:s.c.occtIndex,pickDistance:round(s.d,3)})),r};}});
reg({id:'chamfer',group:'feature',summary:'辺を点で指して面取り（幅 d mm）',params:{points:'[[x,y,z],...]',d:'幅mm',body:'体'},example:{points:[[30,0,12]],d:1},
  run(p){const pts=p.points||(p.point?[p.point]:null);if(!pts)throw new Error('points が要る');const d=num(p.d,NaN);if(!(d>0))throw new Error('d は正の数');
    const seeds=pts.map(q=>pickEdge(q,p.body,p.tol));if(!runOp({type:'edgeop',op:'chamfer',edges:seeds.map(s=>edgeSig(s.b,s.c)),d,ang:45}))throw new Error('面取りできなかった');
    return{edges:seeds.length,d};}});
reg({id:'face.pull',group:'feature',summary:'面を点で指して押し出す/凹ませる（dist>0で出す、<0で削る）',params:{point:'[x,y,z]',dist:'mm',mode:'union|cut など(省略可)',body:'体'},example:{point:[0,0,12],dist:5},
  run(p){const f=pickFace(need(p,'point'),p.body,p.tol);const d=num(p.dist,NaN);if(!Number.isFinite(d)||d===0)throw new Error('dist は 0 以外の数');
    const sel=(f.b.occtFaces||[]);const fi=sel.indexOf(f.f);
    const sig={kind:'occtFace',bodyIdx:idxOf(f.b),faceIndex:fi,p:f.f.center.toArray(),n:f.f.normal.toArray()};
    if(!runOp({type:'facepull',faces:[sig],dist:d,...(p.mode?{mode:p.mode}:{})}))throw new Error('面を動かせなかった');return{face:fi,dist:d};}});
reg({id:'shell',group:'feature',summary:'体を薄い殻にする。開ける面を点で指す（faces）。thickness は壁の厚み',
  params:{body:'体',faces:'[[x,y,z],...] 開ける面の上の点',thickness:'mm'},example:{faces:[[0,0,12]],thickness:2},
  run(p){const b=bodyOf(p.body);const t=num(p.thickness,NaN);if(!(t>0))throw new Error('thickness は正の数');
    const fs=(p.faces||[]).map(q=>{const f=pickFace(q,idxOf(b),p.tol);return{kind:'occtFace',bodyIdx:idxOf(b),faceIndex:b.occtFaces.indexOf(f.f),p:f.f.center.toArray(),n:f.f.normal.toArray()};});
    if(!runOp({type:'shell',bodyIdx:idxOf(b),faces:fs,thickness:t}))throw new Error('殻にできなかった（厚みを減らす）');return{thickness:t,openFaces:fs.length};}});
reg({id:'body.boolean',group:'feature',summary:'体どうしの合体/引き算/交差。op: union|subtract|intersect。bodies の先頭が残る体（subtract は先頭から後ろを引く）',
  params:{op:'union|subtract|intersect',bodies:'[体, 体, ...]'},example:{op:'subtract',bodies:[0,1]},
  run(p){const op=need(p,'op');if(!['union','subtract','intersect'].includes(op))throw new Error('op は union/subtract/intersect');
    const list=need(p,'bodies').map(bodyOf);if(list.length<2)throw new Error('bodies は2つ以上');
    if(!runOp({type:'bodyop',op,bodyIdxs:list.map(idxOf)}))throw new Error('ブーリアン演算に失敗');return{op};}});
reg({id:'body.move',group:'transform',summary:'体を動かす（dx,dy,dz mm）',params:{body:'体',dx:'',dy:'',dz:''},example:{body:0,dx:10},
  run(p){const b=bodyOf(p.body);const op={type:'move',bodyIdxs:[idxOf(b)],dx:num(p.dx,0),dy:num(p.dy,0),dz:num(p.dz,0)};if(!runOp(op))throw new Error('動かせない');return{moved:[op.dx,op.dy,op.dz]};}});
reg({id:'body.rotate',group:'transform',summary:'体を回す。axis: x|y|z、deg 度、pivot は回転中心[x,y,z]',params:{body:'体',axis:'x|y|z',deg:'度',pivot:'[x,y,z](省略=原点)'},example:{body:0,axis:'z',deg:90},
  run(p){const b=bodyOf(p.body);const ax=need(p,'axis');if(!['x','y','z'].includes(ax))throw new Error('axis は x/y/z');
    if(!runOp({type:'rotate',bodyIdxs:[idxOf(b)],axis:ax,deg:num(p.deg,0),pivot:p.pivot||[0,0,0]}))throw new Error('回せない');return{axis:ax,deg:num(p.deg,0)};}});
reg({id:'body.delete',group:'transform',summary:'体を消す',params:{body:'体'},example:{body:0},
  run(p){const b=bodyOf(p.body);if(!runOp({type:'deleteBody',bodyIdx:idxOf(b)}))throw new Error('消せない');return{deleted:b.name};}});
// ---- 履歴・パラメータ・保存 ----------------------------------------------------
reg({id:'history.undo',group:'history',summary:'1つ戻す',params:{},example:{},run(){const n=activeHistoryCount();if(!n&&!(window.CK_PAINT&&window.CK_PAINT.canUndo()))throw new Error('これ以上戻れない');undo();return{activeCount:activeHistoryCount()};}});
reg({id:'history.redo',group:'history',summary:'1つやり直す',params:{},example:{},run(){redo();return{activeCount:activeHistoryCount()};}});
const MARKS=new Map();let markSeq=0;
reg({id:'history.mark',group:'history',summary:'いまの状態に印を付ける。history.rollback で、その印の状態に戻せる（印のあとに足した操作は、取り消し済みのものも含めて捨てる）。画面の「取り消し」が使う',params:{},example:{},
  run(){const id='m'+(++markSeq);MARKS.set(id,snapshot());if(MARKS.size>200)MARKS.delete(MARKS.keys().next().value);return{mark:id,ops:ops.length};}});
reg({id:'history.rollback',group:'history',summary:'history.mark で付けた印の状態へ戻す。印のあとの操作とスケッチは捨てる（やり直しもできなくなる）',params:{mark:'history.mark の戻り'},example:{mark:'m1'},
  run(p){const snap=MARKS.get(String(need(p,'mark')));if(!snap)throw new Error('その印は無い（プロジェクトを作り直した後は使えない）');if(snap.ops>ops.length||snap.sketches>sketches.length)throw new Error('印の状態より前に戻っている（その印は使えない）');
    rollback(snap);for(const[k,v]of[...MARKS])if(v.ops>snap.ops)MARKS.delete(k);return{ops:ops.length,bodies:bodies.length};}});
// ---- 履歴の抑制と並べ替え（2026-12-16）-------------------------------------------------------------------
// 操作は体の「番号」で体を指すので、体の数を変える操作を抑制したり、またいで動かしたりすると、後の操作が別の体を指してしまう。
// そのため: 体を増減させる操作（まとまりの合計が0でないもの）は、後ろに操作があるあいだは抑制・移動を断る（force:true で強行）。
// 実行して、いままで通っていた操作が失敗するようになったら、元に戻して断る。
function historyGroupOf(i){const op=ops[i];if(!op)throw new Error('操作['+i+']が無い（0〜'+(ops.length-1)+'）');
  if(!op.group)return[i];const out=[];ops.forEach((o,k)=>{if(o.group===op.group)out.push(k);});return out;}
function failedSet(){return new Set(ops.filter(o=>o._skipped&&!o.suppressed).map(o=>o.featureId));}
function netBodies(idxs){return idxs.reduce((a,k)=>a+(ops[k]._dBodies||0),0);}
function histBrief(o,k){return(k+1)+'. '+(o.groupLabel||o.label||o.type);}
reg({id:'history.suppress',group:'history',summary:'操作の抑制（消さずに、実行だけやめる）/ 解除。index は inspect.history の番号。同じ命令が積んだ操作（穴の道具と引き算など）は一緒に動く。体を増やす操作を、後ろに操作があるのに抑制すると、後の操作が別の体を指すので断る。抑制して後続の操作が失敗するなら元に戻して断る',
  params:{index:'操作の番号(0始まり)',on:'true=抑制 / false=解除（既定 true）',force:'true で、断る条件でも強行'},example:{index:5,on:true},
  run(p){const i=Math.floor(num(p.index,NaN));const idxs=historyGroupOf(i);const on=p.on!==false;const was=idxs.map(k=>!!ops[k].suppressed);
    if(idxs.every(k=>!!ops[k].suppressed===on))return{message:on?'もう抑制している':'もう抑制していない',changed:0,group:ops[i].group||null};
    const nb=netBodies(idxs),lastIdx=Math.max(...idxs);
    if(nb!==0&&!p.force&&lastIdx<ops.length-1)throw new Error('この操作は体を'+(nb>0?'増やす':'減らす')+'（まとまりの合計 '+(nb>0?'+':'')+nb+'）。後ろの操作が体の番号で体を指すので、'+(on?'抑制':'解除')+'すると別の体を指してしまう。体を増減させない操作（フィレット・穴・カットなど）を抑制するか、force:true');
    const f0=failedSet(),v0=bodies.length?(()=>{try{return massProps(bodies.reduce((a,b)=>b)).volume;}catch(_){return null;}})():null;
    idxs.forEach(k=>{if(on)ops[k].suppressed=true;else delete ops[k].suppressed;});
    replayOps();
    const nf=[...failedSet()].filter(x=>!f0.has(x));
    if(nf.length&&!p.force){idxs.forEach((k,j)=>{if(was[j])ops[k].suppressed=true;else delete ops[k].suppressed;});replayOps();
      throw new Error((on?'抑制':'解除')+'すると後ろの '+nf.length+' 個の操作が失敗する（'+nf.slice(0,3).map(f=>{const k=ops.findIndex(o=>o.featureId===f);return histBrief(ops[k],k);}).join('、')+'）。元に戻した。force:true で強行');}
    return{message:(on?'抑制した':'抑制を解除した')+'（'+idxs.length+'個の操作'+(ops[i].groupLabel?'・'+ops[i].groupLabel:'')+'）',changed:idxs.length,indexes:idxs,group:ops[i].group||null,bodies:bodies.length,failedAfter:nf.length};}});
reg({id:'history.move',group:'history',summary:'操作を前後へ動かす。index=動かす操作（同じまとまりは一緒）、to=動かした先の番号（いまの並びでその操作の前に入れる。末尾は操作の数）、または by=-1/+1 で隣のまとまりと入れ替える。体を増減させる操作が絡む入れ替えは断る。動かして後続が失敗するなら元に戻して断る',
  params:{index:'操作の番号',to:'行き先の番号',by:'-1(前へ)|1(後ろへ)',force:'true で強行'},example:{index:4,by:-1},
  run(p){const i=Math.floor(num(p.index,NaN));const idxs=historyGroupOf(i);const lo=idxs[0],hi=idxs[idxs.length-1];
    if(idxs.some((k,j)=>j&&k!==idxs[j-1]+1))throw new Error('まとまりが飛び飛びなので動かせない');
    // 行き先
    let to;if(p.to!==undefined)to=Math.floor(num(p.to,NaN));
    else{const by=num(p.by,NaN);if(by===-1){if(lo===0)throw new Error('先頭なので、これ以上前へ動かせない');const prevIdxs=historyGroupOf(lo-1);to=prevIdxs[0];}else if(by===1){if(hi>=ops.length-1)throw new Error('末尾なので、これ以上後ろへ動かせない');const nextIdxs=historyGroupOf(hi+1);to=nextIdxs[nextIdxs.length-1]+1;}else throw new Error('to か by(-1|1) が要る');}
    if(!(to>=0&&to<=ops.length))throw new Error('to は 0〜'+ops.length);if(to>=lo&&to<=hi+1)return{message:'位置は変わらない',changed:0};
    // またぐ操作（まとまりの境目に合わせる）
    const crossed=[];if(to<lo){for(let k=to;k<lo;k++)crossed.push(k);}else{for(let k=hi+1;k<to;k++)crossed.push(k);}
    for(const k of crossed){const g=ops[k].group;if(g){const gi=historyGroupOf(k);if(gi.some(x=>x<Math.min(...crossed)||x>Math.max(...crossed)))throw new Error('動かす先がまとまり（'+ops[k].groupLabel+'）の途中。まとまりの境目を指す');}}
    const nbMove=netBodies(idxs),nbCross=netBodies(crossed);
    if((nbMove!==0||nbCross!==0||idxs.some(k=>ops[k]._dBodies&&ops[k].group&&false))&&!p.force)throw new Error('体を増減させる操作（動かす側 '+nbMove+'・またぐ側 '+nbCross+'）が絡むので、動かすと後の操作が別の体を指してしまう。force:true で強行');
    const order=ops.slice();const moved=idxs.map(k=>order[k]);const rest=order.filter((_,k)=>!idxs.includes(k));
    const insertAt=to<lo?to:to-idxs.length;rest.splice(insertAt,0,...moved);
    const f0=failedSet(),oldOps=ops.slice();
    ops.length=0;ops.push(...rest);historyPos=-1;replayOps();
    const nf=[...failedSet()].filter(x=>!f0.has(x));
    if(nf.length&&!p.force){ops.length=0;ops.push(...oldOps);replayOps();throw new Error('動かすと後ろの '+nf.length+' 個の操作が失敗する。元に戻した。force:true で強行');}
    const newIdx=ops.indexOf(moved[0]);return{message:'操作を動かした（'+idxs.length+'個・'+(lo+1)+'→'+(newIdx+1)+'番）',changed:idxs.length,newIndex:newIdx,failedAfter:nf.length};}});
// ---- 構成表（コンフィグ）: 名前つきの「パラメータの値＋抑制する操作」の組。切り替えると全体を作り直す --------------------
const cfgOf=(name)=>{const c=modelConfigs.find(x=>x.name===name);if(!c)throw new Error('構成「'+name+'」が無い。いまの構成: '+(modelConfigs.map(x=>x.name).join(', ')||'なし'));return c;};
function suppressKeyOf(o){return o.group?'g:'+o.group:'f:'+o.featureId;}
function suppressedNow(){const set=new Set();for(const o of ops)if(o.suppressed)set.add(suppressKeyOf(o));return[...set];}
function paramNow(){const out={};for(const[k,v]of Object.entries(modelParameters))out[k]=(typeof v.expr==='string'&&v.expr)?v.expr:v.value;return out;}
function applyConfig(c){
  const overrides={};for(const[k,v]of Object.entries(c.params||{})){if(!modelParameters[k])throw new Error('パラメータ「'+k+'」が無い（parameters.define で作る）');overrides[k]=v;}
  const keep=new Set(c.suppress||[]);ensureFeatureIds(ops);
  for(const o of ops){if(keep.has(suppressKeyOf(o)))o.suppressed=true;else delete o.suppressed;}
  const saved={};for(const k of Object.keys(overrides)){saved[k]={...modelParameters[k]};}
  try{for(const[k,v]of Object.entries(overrides)){if(typeof v==='string'&&Number.isNaN(+v)){modelParameters[k].expr=v;}else{delete modelParameters[k].expr;modelParameters[k].value=+v;}}
    regenerateParametric();}catch(e){for(const[k,v]of Object.entries(saved))modelParameters[k]=v;throw e;}
  refreshParameterList();}
reg({id:'config.define',group:'config',summary:'構成を作る/上書きする。params は {パラメータ名: 値か式}、suppress は抑制する操作の番号（inspect.history の index。同じまとまりは全部）。params 省略=いまのパラメータ全部、suppress 省略=いま抑制している操作。作っただけでは切り替えない（config.activate）',
  params:{name:'構成の名前',params:'{W:60,wall:2}（省略=いまの全パラメータ）',suppress:'[操作の番号,...]（省略=いまの抑制）'},example:{name:'小',params:{W:40}},
  run(p){const name=String(need(p,'name')).trim();if(!name||name.length>60)throw new Error('name は1〜60文字');
    ensureFeatureIds(ops);const params=p.params!==undefined?p.params:paramNow();if(typeof params!=='object'||Array.isArray(params))throw new Error('params は {名前:値}');
    for(const[k,v]of Object.entries(params)){if(!modelParameters[k])throw new Error('パラメータ「'+k+'」が無い。いまのパラメータ: '+(Object.keys(modelParameters).join(', ')||'なし'));if(!(typeof v==='number'||typeof v==='string'))throw new Error('「'+k+'」の値は数か式');}
    let sup;if(p.suppress!==undefined){if(!Array.isArray(p.suppress))throw new Error('suppress は操作の番号の配列');sup=[...new Set(p.suppress.flatMap(i=>historyGroupOf(Math.floor(+i))).map(k=>suppressKeyOf(ops[k])))];}else sup=suppressedNow();
    const c={name,params:JSON.parse(JSON.stringify(params)),suppress:sup};const i=modelConfigs.findIndex(x=>x.name===name);if(i>=0)modelConfigs[i]=c;else modelConfigs.push(c);
    if(modelConfigs.length>64)throw new Error('構成は64個まで');
    return{name,count:modelConfigs.length,params:Object.keys(c.params).length,suppress:sup.length,replaced:i>=0};}});
reg({id:'config.activate',group:'config',summary:'構成に切り替える（パラメータの値を入れ、抑制を付け替えて、全体を作り直す）。失敗したら元に戻す',
  params:{name:'構成の名前'},example:{name:'小'},
  run(p){const c=cfgOf(String(need(p,'name')));const prev={params:paramNow(),sup:suppressedNow(),active:activeConfig};
    try{applyConfig(c);}catch(e){try{applyConfig({params:prev.params,suppress:prev.sup});}catch(_){}throw e;}
    activeConfig=c.name;const fp=modelFingerprint();return{active:c.name,volume_cm3:fp.volume_cm3,bodies:fp.bodies.length,skipped:fp.skipped,suppressed:suppressedNow().length};}});
reg({id:'config.list',group:'config',readonly:true,summary:'構成の一覧（いまの構成・各構成のパラメータ値と抑制する操作の数）',params:{},example:{},
  run(){return{active:activeConfig,count:modelConfigs.length,configs:modelConfigs.map(c=>({name:c.name,params:c.params,suppress:c.suppress.length}))};}});
reg({id:'config.delete',group:'config',summary:'構成を消す（形は変えない）',params:{name:'構成の名前'},example:{name:'小'},
  run(p){const c=cfgOf(String(need(p,'name')));modelConfigs.splice(modelConfigs.indexOf(c),1);if(activeConfig===c.name)activeConfig=null;return{deleted:c.name,count:modelConfigs.length};}});
reg({id:'config.table',group:'config',readonly:true,summary:'構成表。行=パラメータ、列=構成。値が構成ごとに違う行に differs が付く。compare:true なら各構成に切り替えて 体積・外寸・体の数・失敗した操作の数 も表にする（終わると元の構成に戻す）',
  params:{compare:'bool'},example:{compare:true},
  run(p){const names=Object.keys(modelParameters);const cols=modelConfigs.map(c=>c.name);
    const rows=names.map(n=>{const vals=modelConfigs.map(c=>n in(c.params||{})?c.params[n]:null);const cur=modelParameters[n];const set=new Set(vals.filter(v=>v!==null).map(String));return{parameter:n,unit:cur.unit,current:cur.expr||cur.value,values:Object.fromEntries(cols.map((c,i)=>[c,vals[i]])),differs:set.size>1};});
    const out={active:activeConfig,configs:cols,rows};
    out.suppressRows=modelConfigs.map(c=>({config:c.name,suppressed:c.suppress.map(k=>{const o=ops.find(x=>suppressKeyOf(x)===k);return o?histBrief(o,ops.indexOf(o)):k;})}));
    if(p.compare){const back={params:paramNow(),suppress:suppressedNow()};const res=[];
      try{for(const c of modelConfigs){let r;try{applyConfig(c);const fp=modelFingerprint();let size=null;if(bodies.length){const bb=new THREE.Box3();for(const b of bodies){b.mesh.updateMatrixWorld(true);bb.union(new THREE.Box3().setFromObject(b.mesh));}size=bb.getSize(new THREE.Vector3()).toArray().map(x=>round(x,2));}
            r={config:c.name,ok:true,volume_cm3:fp.volume_cm3,size_mm:size,bodies:fp.bodies.length,failedOps:fp.skipped};}catch(e){r={config:c.name,ok:false,error:String(e.message||e)};}res.push(r);}}
      finally{try{applyConfig(back);}catch(_){}}
      out.compare=res;}
    return out;}});
// ---- 履歴の追従・警告・修復（2026-12-18 第8波）。index.html の replayOps / refreshHistory / refreshHistEdit から window.CK_FOLLOW 経由で呼ばれる。
// followRefs が false の間は anchor を一切見ない・付けない（従来どおり座標固定）。警告（problem）は followRefs に関係なく出す。
const FOLLOW_IDS=new Set(['hole','fillet','chamfer','feature.boss','face.offset','draft','feature.dome','feature.snap','feature.emboss','feature.web','rib','feature.lip','feature.lip_pair','joinery.finger','joinery.tab_slot','joinery.dogbone']);
const FOLLOW_RB_IDS=new Set(['feature.lip','feature.lip_pair','joinery.finger','joinery.tab_slot','joinery.dogbone']); // 再計算のたびに命令を作り直す操作
const FOLLOW_PT_IDS=new Set(['feature.dome','feature.snap','feature.emboss']); // 面上の点 point で置く操作（穴と同じしくみ）
const FOLLOW_MODES=[['edge','縁から'],['center','中心から'],['fraction','割合'],['fixed','固定']];
const fK=a=>a==='x'?0:a==='y'?1:2;
function fPos(P,bb){const o=[];for(let k=0;k<3;k++){const mn=bb.min.getComponent(k),mx=bb.max.getComponent(k),v=P[k];o.push({e:(v-mn<=mx-v)?['min',v-mn]:['max',mx-v],c:v-(mn+mx)/2,f:mx>mn?(v-mn)/(mx-mn):0.5,x:v});}return o;}
function fSolve(pos,bb,mode,sideK,sign){const o=[];for(let k=0;k<3;k++){const mn=bb.min.getComponent(k),mx=bb.max.getComponent(k),q=pos[k];let v;
  if(mode==='fixed')v=q.x;
  else if(k===sideK){const s=sign>0?'max':'min',d=sign>0?mx-q.x:q.x-mn;v=s==='max'?mx-(q.d!==undefined?q.d:d):mn+(q.d!==undefined?q.d:d);} // 面が乗る側を保つ（d=その側からの距離。普通は0）
  else if(mode==='center')v=(mn+mx)/2+q.c;
  else if(mode==='fraction')v=mn+q.f*(mx-mn);
  else v=q.e[0]==='min'?mn+q.e[1]:mx-q.e[1];
  o.push(v);}return o;}
function fOnBody(b,P,N,r){ // 面の外側から法線の逆向きにレイを撃つ。中心と縁の4点が体に当たれば「載っている」
  b.mesh.updateMatrixWorld(true);const rc=new THREE.Raycaster();const n=new THREE.Vector3(...N).normalize();const ref=Math.abs(n.z)>0.9?new THREE.Vector3(1,0,0):new THREE.Vector3(0,0,1);
  const u=ref.clone().addScaledVector(n,-ref.dot(n)).normalize(),v=n.clone().cross(u);const pts=[[0,0]];if(r>0)pts.push([r,0],[-r,0],[0,r],[0,-r]);
  for(const [a,c] of pts){const o=new THREE.Vector3(...P).addScaledVector(u,a).addScaledVector(v,c).addScaledVector(n,2);rc.set(o,n.clone().negate());rc.far=4;
    const h=rc.intersectObject(b.mesh,false);if(!h.length||Math.abs(h[0].distance-2)>0.05)return false;}return true;}
function fUV(n){const nn=new THREE.Vector3(...n).normalize();const ref=Math.abs(nn.z)>0.9?new THREE.Vector3(1,0,0):new THREE.Vector3(0,0,1);const u=ref.clone().addScaledVector(nn,-ref.dot(nn)).normalize();return{n:nn,u,v:nn.clone().cross(u)};}
function fMarch(b,C,F,dir){ // 面の上を dir 方向へ進み、面の縁までの距離。途中の穴（体に当たらない所）は飛ばして、いちばん遠い「面の上」を縁とする
  const rcz=new THREE.Raycaster();b.mesh.updateMatrixWorld(true);
  const at=t=>{const o=C.clone().addScaledVector(dir,t).addScaledVector(F.n,2);rcz.set(o,F.n.clone().negate());rcz.far=4;const h=rcz.intersectObject(b.mesh,false);return h.length>0&&Math.abs(h[0].distance-2)<0.05;};
  const bb=new THREE.Box3().setFromObject(b.mesh),L=bb.getSize(new THREE.Vector3()).length(),st=Math.max(0.25,L/600);let last=-1;
  for(let t=0;t<=L;t+=st)if(at(t))last=t;if(last<0)return 0;let lo=last,hi=last+st;
  for(let k=0;k<12;k++){const m=(lo+hi)/2;if(at(m))lo=m;else hi=m;}return lo;}
function fExtent(b,C,n){const F=fUV(n);return{eu:[-fMarch(b,C,F,F.u.clone().negate()),fMarch(b,C,F,F.u)],ev:[-fMarch(b,C,F,F.v.clone().negate()),fMarch(b,C,F,F.v)]};}
function fFaceNear(b,n,target,planarOnly){let best=null,bd=1e18;for(const f of (b.occtFaces||[])){if(!f.planar||!f.center)continue;if(f.normal.dot(new THREE.Vector3(...n))<0.9999)continue;const d=f.center.distanceTo(target);if(d<bd){bd=d;best=f;}}return best;}
function fSolveObl(A,b,bb){ // 斜めの面: 同じ法線の面を探し、面内の相対位置（縁からの距離など）を保つ
  const O=A.obl;const T=new THREE.Vector3(...fSolve(A.pos,bb,'fraction',-1,0));const nn=new THREE.Vector3(...A.n);let f=null,bd=1e18;
  for(const c of (b.occtFaces||[])){if(!c.planar||!c.center||c.normal.dot(nn)<0.9999)continue;const d=Math.abs(T.clone().sub(c.center).dot(c.normal));if(d<bd){bd=d;f=c;}}
  if(!f)throw new Error('同じ向きの斜めの面が今の体に見つからない');
  const F=fUV(A.n),Q=T.clone().addScaledVector(nn,-T.clone().sub(f.center).dot(nn));
  if(!fOnBody(b,Q.toArray(),A.n,0))throw new Error('斜めの面の目印の位置が面に載らない（面が小さくなりすぎた？）');
  const X=fExtent(b,Q,A.n);const m=A.mode;
  const ax=(e,E)=>{if(m==='center')return (E[0]+E[1])/2+O.oc[e];if(m==='fraction')return E[0]+O.fr[e]*(E[1]-E[0]);return O.d[e][0]<=O.d[e][1]?E[0]+O.d[e][0]:E[1]-O.d[e][1];};
  const pu=ax(0,X.eu),pv=ax(1,X.ev);return Q.addScaledVector(F.u,pu).addScaledVector(F.v,pv).toArray();}
function fCylFrame(a){const ref=Math.abs(a.z)>0.9?new THREE.Vector3(1,0,0):new THREE.Vector3(0,0,1);const u=ref.clone().addScaledVector(a,-ref.dot(a)).normalize();return{u,v:a.clone().cross(u)};}
function fTStart(b,a){const{corners}=bboxCorners(b);return Math.min(...corners.map(c=>c.dot(a)));}
function fMakeCyl(b,P,cyl){const a=new THREE.Vector3(...cyl.axis).normalize(),o=new THREE.Vector3(...cyl.p);const F=fCylFrame(a);const w=new THREE.Vector3(...P).sub(o);const t=w.dot(a);const rad=w.clone().addScaledVector(a,-t);
  return{p:cyl.p,axis:a.toArray().map(x=>round(x,6)),r:cyl.r,t:round(new THREE.Vector3(...P).dot(a)-fTStart(b,a),4),ang:round(Math.atan2(rad.dot(F.v),rad.dot(F.u)),6),out:rad.length()>=cyl.r-1e-6};}
function fSolveCyl(A,b){const C=A.cyl,a=new THREE.Vector3(...C.axis),o=new THREE.Vector3(...C.p);let best=null,bd=1e18;
  for(const f of (b.occtFaces||[])){if(f.planar)continue;let c=null;try{c=ckCylOfFace(f);}catch(_){}if(!c||Math.abs(c.axis.dot(a))<0.9999)continue;const w=c.p.clone().sub(o);const d=w.addScaledVector(a,-w.dot(a)).length()+Math.abs(c.r-C.r)*0.01;if(d<bd){bd=d;best=c;}}
  if(!best)throw new Error('同じ向きの円筒面（軸 ['+C.axis.map(x=>round(x,2))+']）が今の体に見つからない');
  const F=fCylFrame(a),s0=fTStart(b,a)+C.t;const q=best.p.clone().addScaledVector(a,s0-best.p.dot(a));
  return q.addScaledVector(F.u,best.r*Math.cos(C.ang)).addScaledVector(F.v,best.r*Math.sin(C.ang)).toArray();}
function fAxisN(n){const a=n.map(Math.abs),k=a.indexOf(Math.max(...a));return a[k]>0.9999?{k,sign:Math.sign(n[k])}:null;}
const fOpBodies=op=>{try{if(op.type==='bodyop'&&op.op==='subtract'&&op.bodyIdxs)return[bodies[op.bodyIdxs[0]]];if(op.type==='edgeop')return[...new Set(op.edges.map(e=>bodies[e.bodyIdx]))];if((op.type==='extrude'&&op.mode==='cut')||(op.type==='facepull'))return bodies.slice();}catch(_){}return null;};
function fMeasure(list){if(!list||!list.length||bodies.length>40||list.some(b=>!b||!b.occtShape))return null;let v=0,f=0;for(const b of list){try{v+=massProps(b).volume;}catch(_){return null;}f+=(b.occtFaces||[]).length;}return{list,v,f};}
let fCache=new Map(),fSkip=new Map(),fProbs=[];
function fHoleAnchor(id){for(const o of ops)if(o.anchor&&o.anchor.id===id&&o.anchor.role==='cut')return o.anchor;return null;}
function fResolveHole(A){ // その穴の今の中心。1回の再計算で1度だけ求める
  if(fCache.has(A.id))return fCache.get(A.id);let res;
  try{const b=bodies[A.bodyIdx];if(!b)throw new Error('穴を開ける体が見つからない');
    const bb=new THREE.Box3().setFromObject(b.mesh);
    if(A.mode==='fixed'){res={P:A.pos.map(q=>q.x)};}
    else if(A.cyl){const P=fSolveCyl(A,b);if(!fOnBody(b,P,new THREE.Vector3(...P).sub(new THREE.Vector3(...A.cyl.p)).projectOnPlane(new THREE.Vector3(...A.cyl.axis)).normalize().toArray(),0))throw new Error('円筒面の上の穴の位置 ['+P.map(x=>round(x,2))+'] が体に載らない（軸の端から '+round(A.cyl.t,1)+'mm の位置が円筒の外）');res={P};}
    else if(A.obl){const P=fSolveObl(A,b,bb);if(!fOnBody(b,P,A.n,A.r))throw new Error('斜めの面で、穴の位置 ['+P.map(x=>round(x,2))+'] が面に載らない（面の縁から '+A.obl.d.map(q=>round(Math.min(q[0],q[1]),1)).join('・')+'mm の位置が面に収まらない）');res={P};}
    else if(!A.axisOK){res={P:A.pos.map(q=>q.x)};}
    else{const P=fSolve(A.pos,bb,A.mode,A.k,A.sign);
      if(!fOnBody(b,P,A.n,A.r))throw new Error('寸法を変えたあと、穴の位置 ['+P.map(x=>round(x,2))+'] が板の上に載らない（縁から'+(A.pos.map((q,k)=>k===A.k?null:round(q.e[1],1)).filter(x=>x!==null).join('・'))+'mm の位置が、板に収まらない）');
      res={P};}
  }catch(e){res={fail:e.message};}
  if(res.P)A.cur=res.P.map(x=>round(x,4));
  fCache.set(A.id,res);return res;}
function fApplyHole(op,A,P){ // 道具のスケッチの枠と、穴のメタを新しい位置へ
  const N=A.n;{const ids=op.type==='extrude'?[op.sketchId]:(op.sections||[]).map(s=>s.sketchId);
    ids.forEach((sid,j)=>{const sk=sketches.find(s=>s.id===sid);if(!sk||!sk.frame)return;const off=(A.off&&A.off[j])||[0,0,0];sk.frame.origin=[P[0]+off[0],P[1]+off[1],P[2]+off[2]];registerSketchFrame(sk);});}
  if(op.hole){const q=A.offp||[0,0,0];op.hole.p=P.map((x,k)=>round(x+q[k],4));}
  if(op.type==='move'&&A.mv){op.dx=A.mv[0]+P[0]-A.p0[0];op.dy=A.mv[1]+P[1]-A.p0[1];op.dz=A.mv[2]+P[2]-A.p0[2];}}
function fSkIds(o){return o.type==='extrude'||o.type==='revolve'||o.type==='sweep'?[o.sketchId]:o.type==='loft'?(o.sections||[]).map(x=>x.sketchId):o.sketchId!==undefined?[o.sketchId]:[];}
const CK_FOLLOW={
  _collect:null,
  rebuild(i){ // 命令を作り直す。元のまとまりの操作を捨て、命令をもう一度実行して出てきた操作と入れ替える
    const head=ops[i],R=head.rebuild;const def=REG.get(R.cmd);if(!def)return null;
    let j=i+1;while(j<ops.length&&head.group&&ops[j].group===head.group)j++;const old=ops.slice(i,j);
    const args=JSON.parse(JSON.stringify(R.args));const mode=(head.anchor&&head.anchor.mode)||'edge';
    const fail=(reason)=>{for(const o of old){o._skipped=true;}head._problem={kind:'failed',reason:'追従できない（作り直し）: '+reason,repairable:false};fProbs.push(i);return{next:j,delta:0,skipped:old.length};};
    try{for(const st of R.sites){const b=bodies[st.bi];if(!b)throw new Error('体['+st.bi+']が無い');const bb=new THREE.Box3().setFromObject(b.mesh);const P=fSolve(st.pos,bb,mode,-1,0).map(x=>round(x,4));if(st.idx===null||st.idx===undefined)args[st.key]=P;else args[st.key][st.idx]=P;}}
    catch(e){return fail(e.message);}
    const n0=bodies.length,pre=new Set(bodies),sk0=sketches.length;CK_FOLLOW._collect=[];let res;
    try{res=def.run(args);if(res&&typeof res.then==='function')throw new Error('この命令は非同期で作り直せない');}
    catch(e){const got=CK_FOLLOW._collect;CK_FOLLOW._collect=null;for(const b of[...bodies])if(!pre.has(b))try{removeBody(b);}catch(_){}
      for(let k=sketches.length-1;k>=sk0;k--){try{disposeSketchGroup(sketches[k]);}catch(_){}sketches.splice(k,1);}return fail(e.message);}
    const nw=CK_FOLLOW._collect;CK_FOLLOW._collect=null;if(!nw.length)return fail('命令が操作を積まなかった');
    for(const o of nw){if(head.group){o.group=head.group;o.groupLabel=head.groupLabel;}}
    nw[0].rebuild=R;nw[0].anchor=head.anchor;
    // 元のまとまりだけが使っていたスケッチを捨てる（作り直しのたびにスケッチが増えないように）
    const keep=new Set();ops.forEach((o,k)=>{if(k<i||k>=j)fSkIds(o).forEach(x=>keep.add(x));});
    const drop=new Set();old.forEach(o=>fSkIds(o).forEach(x=>{if(!keep.has(x))drop.add(x);}));
    for(let k=sketches.length-1;k>=0;k--)if(drop.has(sketches[k].id)){try{disposeSketchGroup(sketches[k]);}catch(_){}sketches.splice(k,1);}
    ops.splice(i,j-i,...nw);const delta=nw.length-(j-i);if(historyPos>=0&&historyPos>i)historyPos+=delta;
    const dB=bodies.length-n0;if(R.dB!==undefined&&dB!==R.dB){nw[0]._problem={kind:'failed',reason:'作り直したら体の数が変わった（'+R.dB+'→'+dB+'）。後ろの操作が別の体を指す恐れ',repairable:false};fProbs.push(i);}
    return{next:i+nw.length,delta};},
  begin(){fCache=new Map();fSkip=new Map();fProbs=[];},
  before(op,i){let ctx=null;
    if(followRefs&&op.anchor){const A=op.anchor;
      if(fSkip.has(A.id))return{skip:true,reason:fSkip.get(A.id),dep:true};
      if(A.kind==='facept'){const r=fResolveHole(A);if(r.fail){fSkip.set(A.id,'追従できない: '+r.fail);return{skip:true,reason:'追従できない: '+r.fail};}
        fApplyHole(op,A,r.P);}
      else if(A.kind==='pt'){const b=bodies[A.bodyIdx];if(!b)return{skip:true,reason:'追従できない: 体が見つからない'};const bb=new THREE.Box3().setFromObject(b.mesh);fApplyHole(op,A,fSolve(A.pos,bb,A.mode,-1,0));}
      else if(A.kind==='ribpts'){const b=bodies[A.bodyIdx];if(!b)return{skip:true,reason:'追従できない: 体が見つからない'};const bb=new THREE.Box3().setFromObject(b.mesh);const sk=sketches.find(x=>x.id===op.sketchId);
        if(sk){const Pl=PLANES[sk.plane],O0=planeOrigin(sk.plane,0),W=A.pos.map(ps=>new THREE.Vector3(...fSolve(ps,bb,A.mode,-1,0)));sk.offset=W[0].clone().sub(O0).dot(Pl.N);const O=planeOrigin(sk.plane,sk.offset);
          const uv=W.map(w=>[w.clone().sub(O).dot(Pl.U),w.clone().sub(O).dot(Pl.V)]),far=uv.map(q=>[q[0]+A.dir[0]*A.reach,q[1]+A.dir[1]*A.reach]).reverse();sk.shapes=[{type:'poly',pts:uv.concat(far),closed:true}];try{rebuildSketchLines(sk);}catch(_){}}}
      else if(A.kind==='bbclip'&&A.at==='min'){const b=bodies[A.bodyIdx];if(!b)return{skip:true,reason:'追従できない: 体が見つからない'};const bb=new THREE.Box3().setFromObject(b.mesh);const sk=sketches.find(x=>x.id===op.sketchId);
        if(sk&&sk.frame){sk.frame.origin=bb.min.toArray();registerSketchFrame(sk);sk.shapes=[{type:'rect',x:0,y:0,w:bb.max.z-bb.min.z,h:bb.max.x-bb.min.x}];try{rebuildSketchLines(sk);}catch(_){}op.depth=bb.max.y-bb.min.y;}}
      else if(A.kind==='bbclip'){const b=bodies[A.bodyIdx];if(!b)return{skip:true,reason:'追従できない: 体が見つからない'};const bb=new THREE.Box3().setFromObject(b.mesh);const sk=sketches.find(x=>x.id===op.sketchId);
        if(sk&&sk.frame){const c=bb.getCenter(new THREE.Vector3()),z=bb.getSize(new THREE.Vector3());sk.frame.origin=c.toArray();registerSketchFrame(sk);sk.shapes=[{type:'rect',x:-z.x/2,y:-z.z/2,w:z.x,h:z.z}];try{rebuildSketchLines(sk);}catch(_){}op.depth=z.y;}}
      else if(A.kind==='faces'){try{fFacesNow(op,A);}catch(e){return{skip:true,reason:'追従できない: '+e.message};}}
      else if(A.kind==='edges'&&op.type==='edgeop'){try{this.edgesNow(op,A);}catch(e){return{skip:true,reason:'追従できない: '+e.message};}}}
    ctx=fMeasure(fOpBodies(op));return ctx?{m:ctx}:null;},
  edgesNow(op,A){ // 辺の指し方（mid）を今の形から求め直す。見つからなければ例外
    op.edges.forEach((sig,j)=>{const R=A.list[j];if(!R)return;let P;
      if(A.mode==='fixed'){P=R.pos.map(q=>q.x);}
      else if(R.rel==='hole'){const HA=fHoleAnchor(R.id);if(!HA)throw new Error('基準にした穴が履歴に無い');const h=fResolveHole(HA);if(h.fail)throw new Error('基準にした穴が外れている');
        P=h.P.slice();const b=bodies[sig.bodyIdx];if(!b)throw new Error('体が見つからない');const bb=new THREE.Box3().setFromObject(b.mesh);const k=HA.k;
        if(R.side){P[k]=R.side==='max'?bb.max.getComponent(k)-R.d:bb.min.getComponent(k)+R.d;}else P[k]=h.P[k]+R.t;}
      else{const b=bodies[sig.bodyIdx];if(!b)throw new Error('体が見つからない');const bb=new THREE.Box3().setFromObject(b.mesh);P=fSolve(R.pos,bb,A.mode,-1,0);}
      sig.mid=P.map(x=>round(x,4));
      if(!resolveEdge(sig))throw new Error('辺が今の形に見つからない（'+(sig.curve==='circle'?'円':'直線')+'の辺 ['+sig.mid.map(x=>round(x,1))+'] 付近）');});},
  after(op,i,ok,err,fk){const m=fk&&fk.m;
    if(!ok||err||op._skipped){const dep=fk&&fk.dep;op._problem={kind:'failed',reason:err||(fk&&fk.reason)||fDefaultReason(op),repairable:fRepairable(op)};}
    else if(m){const v1=m.list.some(b=>!bodies.includes(b))?null:fMeasure(m.list);
      if(v1&&Math.abs(v1.v-m.v)<1e-6*Math.max(1,m.v)&&v1.f===m.f)op._problem={kind:'noop',reason:fNoopReason(op),repairable:fRepairable(op)};}
    if(op._problem)fProbs.push(i);},
  finish(){const n=fProbs.length;const el=document.getElementById('statusMsg');if(!el)return;
    if(n){el.textContent='⚠ '+n+'件の操作が外れました。'+el.textContent;el.style.color='#ff6b6b';}else if(el.style.color==='rgb(255, 107, 107)'||el.style.color==='#ff6b6b')el.style.color='';},
  problems(){return ops.map((o,i)=>o._problem?{index:i,type:o.type,label:o.groupLabel||o.label||o.op||o.type,kind:o._problem.kind,reason:o._problem.reason,repairable:!!o._problem.repairable,anchor:o.anchor?o.anchor.mode:null}:null).filter(Boolean);},
  // ---- 画面
  panel(hl){const wrap=document.createElement('div');wrap.className='ck-follow';wrap.style.cssText='margin:2px 0 6px';
    const lab=document.createElement('label');lab.style.cssText='display:flex;gap:6px;align-items:center;font-size:12px';lab.title='オンにすると、これから作る穴・フィレット・面取りが、寸法を変えたとき位置を合わせて動く（縁から同じ距離など）。オフなら座標固定';
    const cb=document.createElement('input');cb.type='checkbox';cb.id='ckFollowCb';cb.checked=!!followRefs;
    cb.onchange=async()=>{const r=await window.CK_CMD.call('history.follow',{on:cb.checked});if(!r.ok)setStatus(r.error);else setStatus(r.result.message);refreshHistory();};
    lab.append(cb,document.createTextNode('穴・面取りを寸法変更に追従させる'));wrap.appendChild(lab);
    if(followRefs){const un=ops.filter(o=>(o.hole||o.type==='edgeop')&&!o.anchor).length;if(un){const b=document.createElement('button');b.textContent='既存の穴・面取り '+un+'件を今の位置で登録';b.title='いまの形を基準にして追従の設定を付ける';b.onclick=async()=>{const r=await window.CK_CMD.call('history.follow',{on:true,adopt:true});setStatus(r.ok?r.result.message:r.error);refreshHistory();};wrap.appendChild(b);}}
    const pr=CK_FOLLOW.problems();
    if(pr.length){const bn=document.createElement('div');bn.className='ck-warn-banner';bn.style.cssText='background:#5a1d1d;border:1px solid #e5484d;color:#ffd6d6;padding:5px 8px;margin:4px 0;border-radius:4px;font-size:12px';
      bn.textContent='⚠ '+pr.length+'件の操作が外れました（'+pr.filter(p=>p.kind==='failed').length+'件失敗・'+pr.filter(p=>p.kind==='noop').length+'件は実行したが形が変わらない）。赤い行の「直す」で修復できます';wrap.appendChild(bn);}
    const nt=document.createElement('div');nt.className='ck-follow-note';nt.style.cssText='font-size:11px;opacity:.7;margin-top:2px';nt.textContent='追従する操作: 穴・ボス（平面・斜めの面・円筒の側面）・フィレット・面取り・面オフセット・抜き勾配・ドーム・スナップ・エンボス・ウェブ・リブ（線の点を縁からの距離で保ち、範囲を今の外接箱に合わせる）。リップ・リップの組・継手（指継ぎ・タブ＆スロット・ドッグボーン）は再計算のたびに命令を作り直す。追従しない操作: なし（作り直しで点や体が見つからないときは警告）';nt.title='追従しない操作は座標固定のまま';wrap.appendChild(nt);
    hl.appendChild(wrap);},
  row(d,op,i){if(op.anchor){const t=document.createElement('span');t.textContent=' ⇆';t.title='寸法変更に追従: '+(FOLLOW_MODES.find(m=>m[0]===op.anchor.mode)||[0,op.anchor.mode])[1];t.style.opacity='.7';d.firstChild&&d.firstChild.appendChild(t);}
    const p=op._problem;if(!p||op.suppressed)return;d.style.flexWrap='wrap';d.style.borderLeft='3px solid #e5484d';d.style.background='rgba(229,72,77,.12)';d.classList.add('ck-problem');
    const m=document.createElement('div');m.style.cssText='flex-basis:100%;font-size:11px;color:#ff9b9b;padding:2px 0 2px 6px';m.textContent='⚠ '+(p.kind==='noop'?'実行したが形が変わらない: ':'外れた: ')+p.reason;m.title=p.reason;m.className='ck-problem-reason';
    const fix=document.createElement('button');fix.textContent='直す';fix.style.marginLeft='6px';fix.onclick=ev=>{ev.stopPropagation();CK_FOLLOW.repairPanel(i);};m.appendChild(fix);d.appendChild(m);},
  edit(box,op,i){if(!op.anchor)return;const row=document.createElement('div');row.className='row';const l=document.createElement('label');l.textContent='追従のしかた ';
    const s=document.createElement('select');for(const [v,t] of FOLLOW_MODES){const o=document.createElement('option');o.value=v;o.textContent=t;if(op.anchor.mode===v)o.selected=true;s.appendChild(o);}
    s.title='縁から=外接箱の最も近い側からの距離を保つ／中心から=中心からのずれを保つ／割合=範囲に対する割合を保つ／固定=座標固定';
    s.onchange=async()=>{const r=await window.CK_CMD.call('history.anchor',{index:i,mode:s.value});setStatus(r.ok?r.result.message:r.error);refreshHistory();};l.appendChild(s);row.appendChild(l);box.appendChild(row);},
  repairPanel(i){const old=document.getElementById('ckRepair');if(old)old.remove();const op=ops[i];const box=document.createElement('div');box.id='ckRepair';box.style.cssText='position:fixed;right:12px;top:80px;width:340px;max-height:70vh;overflow:auto;background:#222;border:1px solid #e5484d;border-radius:6px;padding:10px;z-index:50;font-size:12px;color:#eee';
    const h=document.createElement('div');h.style.fontWeight='bold';h.textContent='外れた操作を直す: '+opTitle(op,i);box.appendChild(h);
    const rs=document.createElement('div');rs.textContent=op._problem?op._problem.reason:'';rs.style.cssText='margin:4px 0;color:#ff9b9b';box.appendChild(rs);
    const list=document.createElement('div');box.appendChild(list);
    const btn=(t,fn)=>{const b=document.createElement('button');b.textContent=t;b.style.margin='2px';b.onclick=fn;return b;};
    const done=async(r)=>{setStatus(r.ok?r.result.message:r.error);box.remove();refreshHistory();};
    window.CK_CMD.call('history.repair_candidates',{index:i}).then(r=>{if(!r.ok){list.textContent=r.error;return;}
      const c=r.result.candidates||[];if(!c.length)list.textContent='自動の候補はありません（'+(r.result.note||'')+'）';
      c.forEach(k=>{const row=document.createElement('div');row.className='ck-cand';row.style.cssText='border:1px solid #444;margin:3px 0;padding:3px';row.textContent=(k.n+1)+'. '+k.summary+' ';row.onmouseenter=()=>CK_FOLLOW.mark(k);row.onclick=()=>CK_FOLLOW.mark(k);row.appendChild(btn('これで直す',()=>window.CK_CMD.call('history.repair',{index:i,candidate:k.n}).then(done)));list.appendChild(row);});});
    box.append(btn('3Dで選び直す',()=>{CK_FOLLOW.repick(i);setStatus((fHoleOf(i)?'穴の新しい位置の面':'面取り・フィレットの辺')+'を3Dでクリック（Escで中止）');}),btn('この操作を抑制',()=>window.CK_CMD.call('history.suppress',{index:i,on:true,force:true}).then(done)),btn('この操作を消す',()=>{ops.splice(i,1);if(historyPos>=0&&i<historyPos)historyPos--;selHistIdx=-1;replayOps();box.remove();}),btn('閉じる',()=>box.remove()));
    document.body.appendChild(box);},
  _marks:[],
  clearMarks(){for(const m of CK_FOLLOW._marks){try{scene.remove(m);m.geometry&&m.geometry.dispose();}catch(_){}}CK_FOLLOW._marks=[];},
  mark(c){CK_FOLLOW.clearMarks();const mk=o=>{o.renderOrder=999;if(o.material)o.material.depthTest=false;scene.add(o);CK_FOLLOW._marks.push(o);};
    if(c.point){const m=new THREE.Mesh(new THREE.SphereGeometry(2,16,12),new THREE.MeshBasicMaterial({color:0xffd400}));m.position.fromArray(c.point);m.name='ck-mark';mk(m);}
    else if(c.edgeIndex!==undefined){const j=ops.findIndex(o=>o._problem&&o.type==='edgeop');const b=bodies[(ops[j]&&ops[j].edges[c.edge]||{}).bodyIdx];const it=b&&b.occtEdges[c.edgeIndex];if(it){const pts=[];for(const sg of it.chain.segPts){pts.push(sg[0],sg[1]);}const g=new THREE.BufferGeometry().setFromPoints(pts);const l=new THREE.LineSegments(g,new THREE.LineBasicMaterial({color:0xffd400}));l.name='ck-mark';mk(l);}}
    c.marked=CK_FOLLOW._marks.length;},
  repick(i){const el=renderer.domElement;const done=()=>{el.removeEventListener('click',onClick,true);window.removeEventListener('keydown',onKey,true);};
    const onKey=e=>{if(e.key==='Escape'){done();setStatus('選び直しを中止した');}};
    const onClick=async e=>{e.stopPropagation();e.preventDefault();done();const r=el.getBoundingClientRect();const rc=new THREE.Raycaster();rc.setFromCamera(new THREE.Vector2((e.clientX-r.left)/r.width*2-1,-((e.clientY-r.top)/r.height*2-1)),camera);
      const h=rc.intersectObjects(bodies.map(b=>b.mesh),false)[0];if(!h){setStatus('体に当たらなかった。もう一度「3Dで選び直す」');return;}
      const pt=h.point.toArray();const hole=fHoleOf(i);const res=await window.CK_CMD.call('history.repair',hole?{index:i,point:pt}:{index:i,points:[pt]});setStatus(res.ok?res.result.message:res.error);const old=document.getElementById('ckRepair');if(old)old.remove();CK_FOLLOW.clearMarks();refreshHistory();};
    el.addEventListener('click',onClick,true);window.addEventListener('keydown',onKey,true);CK_FOLLOW._pick={i,cancel:done};},
  undoRepair(){const r=fRepairUndo[fRepairUndo.length-1];if(!r||r.nops!==ops.length||r.hist!==historyPos)return false;fRepairUndo.pop();fRestore(r.rec);replayOps();setStatus('修復を取り消した');return true;}
};
function fDefaultReason(op){if(op.type==='edgeop'){try{const miss=op.edges.filter(e=>!resolveEdge(e)).length;if(miss)return '指している辺が今の形に '+miss+'本 見つからない（寸法を変えて辺が無くなった・動いた）';}catch(_){}return '面取り・フィレットできなかった（半径が大きすぎる・辺が無い）';}
  if(op.type==='bodyop'&&op.hole)return '穴を開けられなかった';return '操作を実行できなかった';}
function fNoopReason(op){if(op.type==='bodyop'&&op.hole)return '穴の位置が板の外（または穴の道具が体に届いていない）で、体が変わらなかった';if(op.type==='edgeop')return '辺に丸め・面取りが効かず、体が変わらなかった';return 'この操作は体を変えなかった（体積も面の数も同じ）';}
function fRepairable(op){return !!(op.hole||op.type==='edgeop'||(op.group&&ops.some(o=>o.group===op.group&&o.hole)));}
window.CK_FOLLOW=CK_FOLLOW;
window.__ckProject=(x,y,z)=>{const r=renderer.domElement.getBoundingClientRect();const q=new THREE.Vector3(x,y,z).project(camera);return[r.left+(q.x+1)/2*r.width,r.top+(1-q.y)/2*r.height,q.z];}; // 検査用: 3Dの点→画面の座標（実クリックの位置）
// ---- anchor を作る（followRefs=true のとき、穴・フィレット・面取りの作成直後と history.follow adopt から）
function fMakeHole(gops,P,N,bodyIdx,mode,rOver,bbOver,cyl){ // gops: 命令が積んだ操作（道具のスケッチ・loft・引き算）。穴・ボス共通
  const b=bodies[bodyIdx];if(!b)return 0;const bb=bbOver||new THREE.Box3().setFromObject(b.mesh);const ax=fAxisN(N);const pos=fPos(P,bb);
  let r=rOver||0;if(!rOver)for(const o of gops)if(o.hole)r=Math.max(r,(+o.hole.dia||0)/2);
  const id=gops[0].group||('anc-'+(gops[0].featureId||'x'));
  if(ax){const q=pos[ax.k];q.d=ax.sign>0?bb.max.getComponent(ax.k)-P[ax.k]:P[ax.k]-bb.min.getComponent(ax.k);}
  const base={v:1,kind:'facept',id,mode:mode||'edge',bodyIdx,n:N.map(x=>round(x,6)),axisOK:!!ax,k:ax?ax.k:-1,sign:ax?ax.sign:0,r:round(r,4),pos:pos.map(q=>{const o={e:[q.e[0],round(q.e[1],4)],c:round(q.c,4),f:round(q.f,6),x:round(q.x,4)};if(q.d!==undefined)o.d=round(q.d,4);return o;})};
  if(cyl){base.cyl=fMakeCyl(bodies[bodyIdx],P,cyl);base.axisOK=false;base.k=-1;base.note='円筒面: 軸の端からの距離と軸まわりの角度で追従';}
  else if(!ax){ // 斜めの面: 面の重心・法線・面内の広がり
    const Pv=new THREE.Vector3(...P);let f=null,bd=1e18;for(const c of (b.occtFaces||[])){if(!c.planar||!c.center||c.normal.dot(new THREE.Vector3(...N))<0.9999)continue;const d=Math.abs(Pv.clone().sub(c.center).dot(c.normal));if(d<bd){bd=d;f=c;}}
    if(f&&bd<0.05){const X=fExtent(b,Pv,N);
      base.obl={eu:X.eu.map(x=>round(x,3)),ev:X.ev.map(x=>round(x,3)),d:[[round(-X.eu[0],4),round(X.eu[1],4)],[round(-X.ev[0],4),round(X.ev[1],4)]],fr:[X.eu[1]>X.eu[0]?round(-X.eu[0]/(X.eu[1]-X.eu[0]),6):0.5,X.ev[1]>X.ev[0]?round(-X.ev[0]/(X.ev[1]-X.ev[0]),6):0.5],oc:[round(-(X.eu[0]+X.eu[1])/2,4),round(-(X.ev[0]+X.ev[1])/2,4)]};
      base.note='斜めの面: 面の局所座標（縁からの距離）で追従';}
    else{base.mode='fixed';base.note='斜めの面が見つからないので座標固定';}}
  let n=0;
  for(const o of gops){const A=JSON.parse(JSON.stringify(base));const ids=o.type==='extrude'?[o.sketchId]:o.type==='loft'?(o.sections||[]).map(s=>s.sketchId):[];
    if(ids.length){A.role='tool';A.off=ids.map(sid=>{const sk=sketches.find(s=>s.id===sid);return sk&&sk.frame?sk.frame.origin.map((x,k)=>round(x-P[k],4)):[0,0,0];});}
    else if(o.hole){A.role='cut';A.offp=o.hole.p.map((x,k)=>round(x-P[k],4));}
    else if(o.type==='move'&&!o.moveMode){A.role='mv';A.mv=[+o.dx||0,+o.dy||0,+o.dz||0];A.p0=P.map(x=>round(x,4));}
    else continue;
    o.anchor=A;n++;}
  return n;}
function fMakeEdges(op,mode){
  const list=[];
  for(const sig of op.edges){const C=sig.mid;if(!C||sig.bodyIdx===undefined){return 0;}const b=bodies[sig.bodyIdx];if(!b)return 0;const bb=new THREE.Box3().setFromObject(b.mesh);let R=null;
    if(sig.curve==='circle'){for(const o of ops){const HA=o.anchor;if(!HA||HA.kind!=='facept'||HA.role!=='cut'||o.suppressed||HA.axisOK===false)continue;const H=HA.cur||HA.pos.map(q=>q.x);
      const w=[C[0]-H[0],C[1]-H[1],C[2]-H[2]];const t=w[HA.k];const perp=Math.hypot(...w.map((x,k)=>k===HA.k?0:x));
      if(perp<0.05){R={rel:'hole',id:HA.id,t:round(t,4)};const kk=HA.k,mn=bb.min.getComponent(kk),mx=bb.max.getComponent(kk);
        if(Math.abs(C[kk]-mx)<1e-3)R.side='max',R.d=round(mx-C[kk],4);else if(Math.abs(C[kk]-mn)<1e-3)R.side='min',R.d=round(C[kk]-mn,4);break;}}}
    if(!R)R={rel:'bbox'};R.pos=fPos(C,bb).map(q=>({e:[q.e[0],round(q.e[1],4)],c:round(q.c,4),f:round(q.f,6),x:round(q.x,4)}));list.push(R);}
  op.anchor={v:1,kind:'edges',id:op.group||('anc-'+(op.featureId||'x')),mode:mode||'fraction',role:'edge',list};return 1;}
function fMakeFaces(op,preBB,mode){ // face.offset / draft: faces の sig を、作る前の外接箱に対する重心の位置で記録
  const list=[];for(const sig of op.faces||[]){const b=bodies[sig.bodyIdx],bb=preBB&&preBB[sig.bodyIdx];if(!b||!bb||!sig.p)return 0;const f=b.occtFaces&&b.occtFaces[sig.faceIndex];
    const planar=f?!!f.planar:true;const pos=fPos(sig.p,bb);const ax=fAxisN(sig.n);if(ax){pos[ax.k].d=ax.sign>0?bb.max.getComponent(ax.k)-sig.p[ax.k]:sig.p[ax.k]-bb.min.getComponent(ax.k);}
    list.push({planar,st:f?f.surfaceType:null,n:sig.n.map(x=>round(x,6)),k:ax?ax.k:-1,sign:ax?ax.sign:0,pos:pos.map(q=>{const o={e:[q.e[0],round(q.e[1],4)],c:round(q.c,4),f:round(q.f,6),x:round(q.x,4)};if(q.d!==undefined)o.d=round(q.d,4);return o;})});}
  op.anchor={v:1,kind:'faces',id:op.group||('anc-'+(op.featureId||'x')),mode:mode||'fraction',role:'faces',list};return 1;}
function fFacesNow(op,A){op.faces.forEach((sig,j)=>{const R=A.list[j];if(!R)return;const b=bodies[sig.bodyIdx];if(!b)throw new Error('体が見つからない');const bb=new THREE.Box3().setFromObject(b.mesh);
    let tgt;if(A.mode==='fixed')tgt=R.pos.map(q=>q.x);else{tgt=[];for(let k=0;k<3;k++){const mn=bb.min.getComponent(k),mx=bb.max.getComponent(k),q=R.pos[k];
      tgt.push(k===R.k?(R.sign>0?mx-q.d:mn+q.d):A.mode==='center'?(mn+mx)/2+q.c:A.mode==='edge'?(q.e[0]==='min'?mn+q.e[1]:mx-q.e[1]):mn+q.f*(mx-mn));}}
    const T=new THREE.Vector3(...tgt),nn=new THREE.Vector3(...R.n);let best=null,bd=1e18;
    for(const f of (b.occtFaces||[])){if(!f.center)continue;if(!!f.planar!==!!R.planar)continue;if(R.planar){if(f.normal.dot(nn)<0.999)continue;}else if(R.st!==null&&f.surfaceType!==R.st)continue;const d=f.center.distanceTo(T);if(d<bd){bd=d;best=f;}}
    if(!best||bd>0.5*bb.getSize(new THREE.Vector3()).length())throw new Error((R.planar?'同じ向きの平面':'同じ種類の曲面')+'が今の体に見つからない（面'+(j+1)+'。目印の位置 ['+tgt.map(x=>round(x,1))+'] の近く）');
    sig.faceIndex=b.occtFaces.indexOf(best);sig.p=best.center.toArray();sig.n=best.normal.toArray();});}
function fRbSites(id,p,preBB){ // 命令の引数のうち点（面上の点）を、体の外接箱の縁からの距離で記録
  const out=[],add=(key,idx,P,bi)=>{const bb=preBB&&preBB[bi];if(!bb)throw new Error('体の外接箱が無い');out.push({key,idx,bi,pos:fPos(P,bb).map(q=>({e:[q.e[0],round(q.e[1],4)],c:round(q.c,4),f:round(q.f,6),x:round(q.x,4)}))});};
  if(id==='feature.lip'){const bi=p.body!==undefined?idxOf(bodyOf(p.body)):idxOf(pickFace(p.point,undefined,p.tol).b);add('point',null,p.point,bi);}
  else if(id==='feature.lip_pair'){add('pointA',null,p.pointA,idxOf(bodyOf(p.a)));add('pointB',null,p.pointB,idxOf(bodyOf(p.b)));}
  else if(id==='joinery.dogbone'){const bi=idxOf(bodyOf(p.body));(p.corners||[]).forEach((c,k)=>add('corners',k,c,bi));}
  return out;}
CK_FOLLOW.attach=function(id,p,added,preBB,preSite){let n=0;
  if(FOLLOW_RB_IDS.has(id)){if(!added.length)return 0;const head=added[0];const sites=fRbSites(id,p,preBB);
    head.rebuild={v:1,cmd:id,args:JSON.parse(JSON.stringify(p)),sites,dB:added.reduce((a,o)=>a+(o._dBodies||0),0)};
    head.anchor={v:1,kind:'rebuild',id:head.group||('anc-'+(head.featureId||'x')),mode:'edge',role:'rebuild',note:'作り直し: 再計算のたびに命令（'+id+'）を、点を求め直して同じ寸法で作り直す'};return 1;}
  if(id==='rib'){if(!preSite||!preSite.rib||!preBB||!preBB[preSite.bi])return 0;const bb=preBB[preSite.bi],gid=added[0].group||('anc-'+(added[0].featureId||'x'));
    const tool=added.find(o=>o.type==='extrude'&&o.label==='リブ'),clip=added.find(o=>o.type==='extrude'&&o.label==='リブの範囲'),un=added.find(o=>o.type==='bodyop'&&o.rib);if(!tool||!clip||!un)return 0;
    const sk=sketches.find(x=>x.id===tool.sketchId);if(!sk)return 0;const Pl=PLANES[sk.plane],O=planeOrigin(sk.plane,sk.offset||0);const pts=un.rib.points,dir=un.rib.dir,sh=sk.shapes[0].pts;const reach=Math.hypot(sh[pts.length][0]-pts[pts.length-1][0],sh[pts.length][1]-pts[pts.length-1][1]);
    const pos=pts.map(q=>fPos(O.clone().addScaledVector(Pl.U,+q[0]).addScaledVector(Pl.V,+q[1]).toArray(),bb).map(z=>({e:[z.e[0],round(z.e[1],4)],c:round(z.c,4),f:round(z.f,6),x:round(z.x,4)})));
    tool.anchor={v:1,kind:'ribpts',id:gid,mode:'edge',role:'tool',bodyIdx:preSite.bi,pos,dir,reach:round(reach,4),note:'リブ: 線の端点を外接箱の縁からの距離で保ち、範囲の箱を今の外接箱に合わせる'};
    clip.anchor={v:1,kind:'bbclip',id:gid,mode:'edge',role:'clip',bodyIdx:preSite.bi,at:'min'};return 2;}
  if(id==='feature.web'){if(!preSite||!preSite.web||!preBB||!preBB[preSite.bi])return 0;const bb=preBB[preSite.bi],P=preSite.a,gid=added[0].group||('anc-'+(added[0].featureId||'x'));let n2=0;
    const pos=fPos(P,bb).map(q=>({e:[q.e[0],round(q.e[1],4)],c:round(q.c,4),f:round(q.f,6),x:round(q.x,4)}));
    for(const o of added){if(o.type!=='extrude')continue;const sk=sketches.find(x=>x.id===o.sketchId);if(!sk||!sk.frame)continue;
      if(o.label==='ウェブの範囲'){o.anchor={v:1,kind:'bbclip',id:gid,mode:'edge',role:'clip',bodyIdx:preSite.bi};n2++;}
      else{o.anchor={v:1,kind:'pt',id:gid,mode:'edge',role:'tool',bodyIdx:preSite.bi,pos,off:[sk.frame.origin.map((x,k)=>round(x-P[k],4))],note:'ウェブ: 線の点 a を外接箱の縁からの距離で保ち、範囲の箱を今の体の外接箱に合わせる'};n2++;}}
    return n2;}
  if(FOLLOW_PT_IDS.has(id)){if(!preSite)return 0;return fMakeHole(added,preSite.p0.toArray(),preSite.N.toArray(),preSite.bi,null,0,preBB&&preBB[preSite.bi],preSite.cyl);}
  if(id==='feature.boss'&&ckLastSite&&ckLastSite.cyl){const S=ckLastSite;const un=added.find(o=>o.type==='bodyop'&&o.op==='union');const bi=un?un.bodyIdxs[0]:0;return fMakeHole(added,S.p0.toArray(),S.N.toArray(),bi,null,(+p.outerDia||0)/2,preBB&&preBB[bi],S.cyl);}
  if(id==='feature.boss'){const f=pickFace(p.point,p.body,p.tol);const P0=vec(p.point);const N=f.f.normal.clone().normalize();P0.addScaledVector(N,-P0.clone().sub(f.f.center).dot(N));const un=added.find(o=>o.type==='bodyop'&&o.op==='union');const bi=un?un.bodyIdxs[0]:idxOf(f.b);n=fMakeHole(added,P0.toArray(),N.toArray(),bi,null,(+p.outerDia||0)/2,preBB&&preBB[bi]);return n;}
  if(id==='face.offset'||id==='draft'){const o=added.find(x=>x.type==='faceoffset'||x.type==='draft');if(o)n=fMakeFaces(o,preBB,null);return n;}
  if(id==='hole'){const cut=added.find(o=>o.type==='bodyop'&&o.hole&&o.hole.part==='main');if(cut){n=fMakeHole(added,cut.hole.p,cut.hole.d.map(x=>-x),cut.bodyIdxs[0],null,0,null,cut.hole.cyl||null);}}
  else{const e=added.find(o=>o.type==='edgeop');if(e)n=fMakeEdges(e,null);}return n;};
CK_FOLLOW.adopt=function(){let n=0;const seen=new Set();
  ops.forEach((o,i)=>{if(o.anchor||o.suppressed)return;
    if(o.hole&&o.hole.part==='main'&&o.type==='bodyop'){const g=o.group?ops.filter(x=>x.group===o.group):[o];if(g.some(x=>x.anchor))return;n+=fMakeHole(g,o.hole.p,o.hole.d.map(x=>-x),o.bodyIdxs[0],null)?1:0;}
    else if(o.type==='edgeop'){try{n+=fMakeEdges(o,null);}catch(_){}}});return n;};

reg({id:'history.problems',group:'history',readonly:true,summary:'履歴の再計算で外れた操作の一覧。kind: failed=実行に失敗してスキップ／noop=実行したが体の体積も面の数も変わらず何もしていない（穴が板の外に出た等）。reason に理由、repairable=true なら history.repair_candidates で直す候補を出せる',params:{},example:{},
  run(){const pr=CK_FOLLOW.problems();return{count:pr.length,problems:pr,followRefs:!!followRefs};}});
reg({id:'history.follow',group:'history',summary:'穴・フィレット・面取りを寸法変更に追従させる設定（プロジェクトごと。既定オフ＝座標固定）。on:true にすると、これから作る穴・面取りが「外接箱の縁からの距離」などで位置を記録し、寸法を変えたとき（パラメータ・履歴の数値・構成表）に位置を求め直す。adopt:true を付けると、既にある穴・面取りにも「今の位置」を基準に設定を付ける。on:false で追従の設定を外す（anchor は消える）',
  params:{on:'true|false',adopt:'true で既存の穴・面取りにも設定を付ける（既定 false）'},example:{on:true},
  run(p){const on=p.on!==false;let n=0;if(on){followRefs=true;if(p.adopt===true)n=CK_FOLLOW.adopt();}else{followRefs=false;ops.forEach(o=>{delete o.anchor;delete o.rebuild;});}
    replayOps();const pr=CK_FOLLOW.problems();
    return{followRefs:!!followRefs,adopted:n,problems:pr.length,message:on?('追従をオンにした'+(p.adopt===true?'（既存'+n+'件に設定を付けた）':'')):'追従をオフにした（座標固定に戻した）'};}});
reg({id:'history.anchor',group:'history',summary:'操作の追従のしかたを変える。mode: edge=縁から（面内の各軸で、最も近い外接箱の側からの距離を保つ。既定）／center=中心から／fraction=割合／fixed=今までどおり座標固定。同じ命令が積んだまとまり（穴の道具と引き算）は一緒。読み取りは inspect.history の anchor',
  params:{index:'操作の番号(0始まり)',mode:'edge|center|fraction|fixed'},example:{index:2,mode:'center'},
  run(p){const i=Math.floor(num(p.index,NaN));const idxs=historyGroupOf(i);const mode=String(p.mode);if(!['edge','center','fraction','fixed'].includes(mode))throw new Error('mode は edge/center/fraction/fixed');
    const t=idxs.filter(k=>ops[k].anchor);if(!t.length)throw new Error('この操作には追従の設定が無い（history.follow で on:true・adopt:true にする。追従するのは穴・フィレット・面取り）');
    t.forEach(k=>{ops[k].anchor.mode=mode;});replayOps();return{index:i,mode,problems:CK_FOLLOW.problems().length,message:'追従のしかたを「'+(FOLLOW_MODES.find(m=>m[0]===mode)||[0,mode])[1]+'」にした'};}});
// ---- 修復（外れた操作の参照を付け替える）
let fRepairUndo=[];
function fGroupOps(i){return ops[i].group?ops.map((o,k)=>o.group===ops[i].group?k:-1).filter(k=>k>=0):[i];}
function fHoleOf(i){const g=fGroupOps(i);const k=g.find(k=>ops[k].hole&&ops[k].hole.part==='main'&&ops[k].type==='bodyop');if(k===undefined)return null;const c=ops[k];return{g,k,cut:c,P:c.hole.p.slice(),N:c.hole.d.map(x=>-x),bodyIdx:c.bodyIdxs[0],r:Math.max(...g.map(x=>ops[x].hole?(+ops[x].hole.dia||0)/2:0))};}
function fSave(idxs){const rec={ops:idxs.map(k=>({k,json:JSON.stringify(ops[k],(key,v)=>key.startsWith('_')?undefined:v),keep:Object.keys(ops[k]).filter(x=>x.startsWith('_')).map(x=>[x,ops[k][x]])})),sk:sketches.map(s=>s.frame?[s.id,JSON.stringify(s.frame)]:null).filter(Boolean)};return rec;}
function fRestore(rec){rec.ops.forEach(r=>{const o=JSON.parse(r.json);const t=ops[r.k];for(const key of Object.keys(t))if(!key.startsWith('_'))delete t[key];Object.assign(t,o);});
  rec.sk.forEach(([id,j])=>{const s=sketches.find(x=>x.id===id);if(s){s.frame=JSON.parse(j);registerSketchFrame(s);}});}
function fTotalVol(){let v=0;for(const b of bodies){try{v+=massProps(b).volume;}catch(_){}}return v;}
function fHoleCands(i){const H=fHoleOf(i);if(!H)return{candidates:[],note:'穴の操作ではない'};const b=bodies[H.bodyIdx];if(!b)return{candidates:[],note:'穴を開ける体が無い'};
  const n=new THREE.Vector3(...H.N),P=new THREE.Vector3(...H.P),out=[];const L=(pt)=>{const rc=new THREE.Raycaster(new THREE.Vector3(...pt).addScaledVector(n,2),n.clone().negate(),0,1e5);b.mesh.updateMatrixWorld(true);const h=rc.intersectObject(b.mesh,false);return h.length?h[h.length-1].distance-h[0].distance:0;};
  for(const f of (b.occtFaces||[])){if(!f.planar||!f.center)continue;const d=f.normal.dot(n);if(d<0.999)continue; // 穴の向きは変えない（逆向きの面は候補にしない）
    const Q=P.clone().addScaledVector(f.normal,-P.clone().sub(f.center).dot(f.normal));let pt=null,t=0;
    for(let s=0;s<=40;s++){t=s/40;const c=Q.clone().lerp(f.center,t);if(fOnBody(b,c.toArray(),f.normal.toArray(),H.r+0.2)){pt=c;break;}}
    if(!pt)continue;const moved=pt.distanceTo(P);const len=L(pt.toArray());
    out.push({n:0,point:pt.toArray().map(x=>round(x,3)),normal:f.normal.toArray().map(x=>round(x,3)),face:{center:f.center.toArray().map(x=>round(x,2)),area:round(f.area||0,1)},moved:round(moved,3),sameDir:d>0,
      expect_volume_change_mm3:-round(Math.PI*H.r*H.r*len,1),summary:'穴(Ø'+round(2*H.r,2)+')を ['+pt.toArray().map(x=>round(x,2))+'] へ動かす（元の位置から '+round(moved,1)+'mm。体積の見込み '+(-round(Math.PI*H.r*H.r*len,0))+' mm³）'});}
  out.sort((a,c)=>(c.sameDir-a.sameDir)||(a.moved-c.moved));out.forEach((c,k)=>c.n=k);
  return{candidates:out.slice(0,6),note:out.length?null:'穴が載る平らな面（同じ向き）が体に無い（板の寸法が穴の径より小さい等）'};}
function fEdgeCands(i){const op=ops[i];if(op.type!=='edgeop')return{candidates:[],note:'辺の操作ではない'};const out=[];
  op.edges.forEach((sig,j)=>{if(resolveEdge(sig))return;const b=bodies[sig.bodyIdx];if(!b||!sig.mid)return;const T=new THREE.Vector3(...sig.mid);
    (b.occtEdges||[]).forEach((it,ei)=>{const c=it.chain;if((sig.curve==='circle')!==!!c.circle)return;const m=c.circle?c.center:c.mid;const d=m.distanceTo(T);let len=0;try{len=c.segPts.reduce((a,s)=>a+s[0].distanceTo(s[1]),0);}catch(_){}
      const dd=sig.dir&&c.d?Math.abs(new THREE.Vector3(...sig.dir).dot(c.d)):1;out.push({edge:j,edgeIndex:ei,mid:m.toArray().map(x=>round(x,3)),curve:sig.curve||'curve',r:c.circle?round(c.r,3):0,length:round(len,2),dist:round(d,3),score:d+(1-dd)*50});});});
  const bestPer={},seen=new Set();out.sort((a,c)=>a.score-c.score);const res=[];for(const c of out){const key=c.edge+'|'+c.mid+'|'+c.r+'|'+c.length;if(seen.has(key))continue;seen.add(key);bestPer[c.edge]=(bestPer[c.edge]||0)+1;if(bestPer[c.edge]<=4)res.push(c);}
  res.forEach((c,k)=>{c.n=k;c.summary='指している辺'+(c.edge+1)+'を、'+(c.curve==='circle'?'円の辺（半径'+c.r+'）':'直線の辺（長さ'+c.length+'）')+' 中点['+c.mid.map(x=>round(x,1))+']（今の指し方から '+c.dist+'mm）に付け替える';});
  return{candidates:res.slice(0,8),note:res.length?null:'近い辺が体に無い'};}
function fCands(i){const op=ops[i];if(!op)throw new Error('操作['+i+']が無い');return fHoleOf(i)?fHoleCands(i):(op.type==='edgeop'?fEdgeCands(i):{candidates:[],note:'この種類の操作は自動の候補が無い（抑制か削除を選ぶ）'});}
function fApply(i,c,P){ // c: 候補 / P: 点（穴）
  const H=fHoleOf(i);
  if(H){const np=P||c.point;const delta=np.map((x,k)=>x-H.P[k]);const hadA=!!H.cut.anchor,mode=H.cut.anchor&&H.cut.anchor.mode;
    for(const k of H.g){const o=ops[k];const ids=o.type==='extrude'?[o.sketchId]:o.type==='loft'?(o.sections||[]).map(s=>s.sketchId):[];ids.forEach(sid=>{const sk=sketches.find(s=>s.id===sid);if(sk&&sk.frame){sk.frame.origin=sk.frame.origin.map((x,q)=>x+delta[q]);registerSketchFrame(sk);}});if(o.hole)o.hole.p=np.map(x=>round(x,4));delete o.anchor;}
    if(hadA||followRefs){const g=H.g.map(k=>ops[k]);fMakeHole(g,np,H.N,H.bodyIdx,mode||null);}return;}
  const op=ops[i];const hadA=!!op.anchor,mode=op.anchor&&op.anchor.mode;
  if(c&&c.edge!==undefined){const b=bodies[op.edges[c.edge].bodyIdx];const it=b.occtEdges[c.edgeIndex];op.edges[c.edge]=edgeSig(b,it.chain);}
  else if(Array.isArray(P)){const sigs=P.map(q=>{const s=pickEdge(q,undefined,undefined);return edgeSig(s.b,s.c);});op.edges=sigs;}
  delete op.anchor;if(hadA||followRefs)fMakeEdges(op,mode||null);}
reg({id:'history.repair_candidates',group:'history',readonly:true,summary:'外れた（失敗した・効かなかった）穴・フィレット・面取りの、直す候補。穴: 同じ向きの面とその上で穴が載る最も近い点（体積の見込みつき）。面取り・フィレット: 指している辺の代わりになる近い辺（今の指し方からの距離で順位）。dry:true なら、候補を実際に当てて再計算し、体積と警告の数を測ってから元に戻す（遅い）。適用は history.repair',
  params:{index:'外れた操作の番号(0始まり)',dry:'true で各候補の適用後の体積・警告数を実測'},example:{index:3},
  run(p){const i=Math.floor(num(p.index,NaN));const r=fCands(i);const pr=ops[i]._problem;
    if(p.dry===true){const rec=fSave(fGroupOps(i));const keepFollow=followRefs;for(const c of r.candidates){try{fApply(i,c,null);replayOps();c.after={volume_mm3:round(fTotalVol(),2),problems:CK_FOLLOW.problems().length,fixed:!ops[i]._problem};}catch(e){c.after={error:e.message};}fRestore(rec);}replayOps();}
    return{index:i,problem:pr||null,candidates:r.candidates,note:r.note,suppress:'history.suppress {index}',remove:'画面の × か、操作を消す'};}});
reg({id:'history.repair',group:'history',summary:'外れた穴・フィレット・面取りの参照を付け替えて直す。candidate=history.repair_candidates の番号／point=[x,y,z]（穴の新しい中心。面の上の点）／points=[[x,y,z],...]（面取り・フィレットの辺を指す点）。付け替えたあと全体を再計算し、直ったか（その操作の警告が消えたか）を返す。mode で追従のしかた（edge/center/fraction/fixed）も直せる。history.repair_undo で直す前に戻せる',
  params:{index:'外れた操作の番号',candidate:'候補の番号',point:'[x,y,z]',points:'[[x,y,z],...]',mode:'edge|center|fraction|fixed（省略可）'},example:{index:3,candidate:0},
  run(p){const i=Math.floor(num(p.index,NaN));const op=ops[i];if(!op)throw new Error('操作['+i+']が無い');const H=fHoleOf(i);
    let c=null,P=null;
    if(p.candidate!==undefined){const cs=fCands(i).candidates;c=cs[Math.floor(num(p.candidate,-1))];if(!c)throw new Error('候補 '+p.candidate+' が無い（0〜'+(cs.length-1)+'）。history.repair_candidates で一覧');}
    else if(H&&p.point)P=vec(p.point).toArray();else if(!H&&p.points)P=p.points;else throw new Error('candidate か point（穴）／points（面取り・フィレット）を渡す');
    const before=op._problem?{...op._problem}:null;const idxs=fGroupOps(i);const rec=fSave(idxs);fRepairUndo.push({rec,i,nops:ops.length,hist:historyPos});
    try{fApply(i,c,P);if(p.mode){const tg=(H?H.g:[i]);tg.forEach(k=>{if(ops[k].anchor)ops[k].anchor.mode=String(p.mode);});}replayOps();}
    catch(e){fRestore(rec);fRepairUndo.pop();replayOps();throw e;}
    const fixed=idxs.every(k=>!ops[k]._problem);return{index:i,fixed,problemBefore:before,problemNow:ops[i]._problem||null,problems:CK_FOLLOW.problems().length,volume_mm3:round(fTotalVol(),2),message:fixed?'直した（警告が消えた）':'付け替えたが、まだ外れている: '+ops[i]._problem.reason};}});
reg({id:'history.repair_undo',group:'history',summary:'直前の history.repair を取り消して、直す前の参照に戻す（何度でも順に戻せる）',params:{},example:{},
  run(){const r=fRepairUndo.pop();if(!r)throw new Error('戻せる修復が無い');fRestore(r.rec);replayOps();return{index:r.i,problems:CK_FOLLOW.problems().length,message:'修復を取り消した'};}});
reg({id:'history.rebuild',group:'history',summary:'履歴を全部作り直す（パラメータを変えたあと等）',params:{},example:{},run(){replayOps();return{ops:ops.length,skipped:ops.filter(o=>o._skipped).length};}});
reg({id:'parameters.set',group:'parameters',summary:'（parameters.define と同じ。互換のため残す）名前つきパラメータを作る/変える',params:{name:'英字で始まる名前',value:'数',unit:'mm'},example:{name:'wall',value:2,unit:'mm'},
  run(p){const name=String(need(p,'name'));if(!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name))throw new Error('名前は英字で始まる英数字');const v=num(p.value,NaN);if(!Number.isFinite(v))throw new Error('value は数');
    const unit=PARAM_UNITS.has(p.unit)?p.unit:(modelParameters[name]?.unit||'mm');modelParameters[name]={value:v,unit};refreshParameterList();return{name,value:v,unit};}});
reg({id:'project.circles',group:'project',summary:'円を真円(円弧)で押し出すか、64角形にするかを切り替える。切り替えたあと history.rebuild で作り直す。真円は穴を穴として STEP に出せる。保存済みのプロジェクトは変えない（保存に印が付く）',params:{mode:'arc|poly64'},example:{mode:'arc'},
  run(p){const m=need(p,'mode');if(!['arc','poly64'].includes(m))throw new Error('mode は arc / poly64');circleMode=m==='arc'?'arc':'poly';replayOps();return{circles:m,note:'履歴を作り直した。面や辺の番号が変わるので、番号で指した操作（フィレットなど）は失敗することがある'};}});
reg({id:'project.front',group:'project',summary:'モデルの「正面」を宣言する（+z|-z|+x|-x|none）。三面図・六面図・アイソメは、この向きから見て描く。省略すると、図面は紙の収まりで向きを自動選択するので、左右が反転して見えることがある。操作者がいるモデル（コントローラなど）は、操作者側を正面にする',
  params:{front:'+z|-z|+x|-x|none。省略=いまの値を返す'},example:{front:'-z'},
  run(p){if(p.front!==undefined){const f=String(p.front).toLowerCase();if(f==='none'||f==='')drawingFront=null;else if(['+z','-z','+x','-x'].includes(f))drawingFront=f;else throw new Error('front は +z / -z / +x / -x / none');}
    return{front:drawingFront,note:drawingFront?'図面・アイソメはこの向きから見て描く':'未宣言（図面は紙の収まりで自動選択）'};}});
reg({id:'project.save',group:'project',summary:'いまの状態を .cadkit.json 相当の JSON として返す（ファイルには書かない。書くのは呼び出し側）',params:{},example:{},readonly:true,
  run(){return{project:projectData()};}});
reg({id:'project.new',group:'project',summary:'空の状態にする（作業中のものは破棄される）。kernel:occt は B-rep（面・辺を点で指せる）。OCCTの読み込みを待つので最初は十数秒かかる',params:{kernel:'occt|manifold(既定 occt)',circles:'arc(既定: 円を真円で作る)|poly64(従来の64角形)'},example:{kernel:'occt',circles:'arc'},
  async run(p){const want=p.kernel||'occt';
    if(want==='occt'&&!OCCT){const ok=await ensureOCCT().catch(()=>false);if(!ok||!OCCT)throw new Error('OCCT（B-repカーネル）を読み込めない。file:// なら ?allowFileOCCT=1 が要る');}
    resetForSample();setKernelMode(want);followRefs=false;modelParameters={};modelConfigs=[];activeConfig=null;drawingRevisions=[];drawingTemplate={name:'standard',fields:{},logo:null};sheetMetalBuilt=null;circleMode=(want==='occt'&&p.circles!=='poly64')?'arc':'poly';
    if(want==='occt'&&projectKernel!=='occt')throw new Error('OCCT に切り替えられなかった');
    return{kernel:projectKernel,circles:circleMode==='arc'?'arc':'poly64'};}});
// ---- 板金（sheetmetal-glue.js） -----------------------------------------------
reg({id:'sheetmetal.sample',group:'sheetmetal',readonly:true,summary:'板金の spec の見本（v7 筐体）',params:{},example:{},run(){return{spec:window.CK_SM.sampleSpec()};}});
reg({id:'sheetmetal.check',group:'sheetmetal',readonly:true,summary:'板金の寸法を検査（展開長・外寸・曲げ表・穴表・要確認）',params:{spec:'板金spec(省略=見本)',overrides:'paramsの差し替え'},example:{},
  run(p){const S=window.CK_SM.build(p.spec||window.CK_SM.sampleSpec(),p.overrides);const o={flatLength:S.flatLength,mouldDepth:S.mouldBox.depth,mouldHeight:S.mouldBox.height,bends:window.CK_SM.bendTable(S),holes:window.CK_SM.holeTable(S),warnings:S.warnings};
    if(S.hems)o.hems=smBrief(S).hems;if(S.beads){o.beads=window.CK_SM.beadTable(S);o.beadDraw=S.beadDraw;o.flatLengthBlank=S.flatLengthBlank;}
    if(S.perforations){o.perforations=window.CK_SM.perfTable(S);o.perfHoles=S.perfHoles.length;}if(S.standard)o.standard=S.standard;return o;}});
reg({id:'sheetmetal.build',group:'sheetmetal',summary:'板金の3D（断面＋穴）を作る。履歴に積む（reset:false で今のモデルに足す）。spec に hems（ヘム）・beads（ビード）を書くと、それも作る（sheetmetal.hem / sheetmetal.bead を見る）',params:{spec:'板金spec(省略=見本)',reset:'bool(既定 false)',z0:'',y0:'',perforations:'[穴あけ配置...]（spec.perforations に足す。sheetmetal.perforate を見る）',standard:'{material,thickness,innerR?}（spec.standard に入れる。sheetmetal.standards を見る）'},example:{},
  run(p){let spec=p.spec||window.CK_SM.sampleSpec();if(p.perforations||p.standard){spec=JSON.parse(JSON.stringify(spec));if(p.perforations)spec.perforations=(spec.perforations||[]).concat(Array.isArray(p.perforations)?p.perforations:[p.perforations]);if(p.standard)spec.standard=p.standard;}
    const S=buildSheetMetal3D(spec,{reset:p.reset===true,z0:p.z0,y0:p.y0});const o={flatLength:S.flatLength,holes:S.holes.length,warnings:S.warnings};
    if(S.hems)o.hems=S.hems.length;if(S.beads)o.beads=S.beads.length;if(S.perfHoles)o.perfHoles=S.perfHoles.length;return o;}});
reg({id:'sheetmetal.flat',group:'sheetmetal',readonly:true,summary:'展開図 SVG・DXF・曲げ表(md) の文字列を返す',params:{spec:'',overrides:''},example:{},
  run(p){return window.__sheetMetalFlat(p.spec,p.overrides);}});
// ---- ヘム・ビード・既存の体を板金として認識（2026-12-18）。計算は sheetmetal-core.js、3D は sheetmetal-glue.js
const smSpecOf=p=>JSON.parse(JSON.stringify(p.spec||(typeof sheetMetalSpec!=='undefined'&&sheetMetalSpec)||window.CK_SM.sampleSpec()));
const smBrief=S=>({flatLength:S.flatLength,warnings:S.warnings,hems:S.hems?S.hems.map(h=>({id:h.id,type:h.type,end:h.end,side:h.side,R:h.R,angle:h.angle,gap:h.gap,returnLength:h.lenT,allowance:h.BA,added:h.added})):undefined,
  beads:S.beads?window.CK_SM.beadTable(S):undefined,beadDraw:S.beadDraw||undefined,flatLengthBlank:S.flatLengthBlank});
reg({id:'sheetmetal.hem',group:'sheetmetal',summary:'板金の自由端を折り返す（ヘム）。種類 closed=ぴったり閉じる / open=隙間 gap を残す / teardrop=涙形（輪の内側R・角度 180 超） / rolled=巻き込み（半径と角度）。曲げ表に種別 hem の行が付き、展開長・DXFの曲げ線にも入る。展開長への加算 = θ·(内R+K·t) + 戻り長さ（closed/open の length は外側から測る。戻り長さ = length − (内R+t)）。spec を省略すると、直近の板金（無ければ見本）に hems を付ける',
  params:{spec:'板金spec(省略=直近の板金か見本)',hems:'[{id?,end:"end"|"start"(自由端),type:"closed"|"open"|"teardrop"|"rolled",length:戻り長さmm(closed/open=外側基準,既定4t / teardrop=接線基準,既定3t),gap:隙間mm(open。既定t),R:内側R(teardrop/rolled。既定t),angle:度(teardrop 既定200 / rolled 既定270),side:"in"|"out"(既定 in=内側へ折る),measure:"outer"|"tangent"}] 1つのオブジェクトでも可。自由端ごとに1つ',build:'bool(既定 true。false=計算だけ)',reset:'bool(既定 false)'},
  example:{hems:[{end:'end',type:'closed',length:12}],build:false},
  run(p){const spec=smSpecOf(p);spec.hems=Array.isArray(p.hems)?p.hems:[need(p,'hems')];
    const S=window.CK_SM.build(spec);
    if(p.build!==false){buildSheetMetal3D(spec,{reset:p.reset===true});}
    return Object.assign({formula:window.CK_SM.HEM_FORMULA,hemFlat:S.hemFlat},smBrief(S));}});
reg({id:'sheetmetal.pathflange',group:'sheetmetal',summary:'平板の縁（折れ線・円弧の連なり）に沿ってフランジを立てる。展開の出っ張り e = 脚 + 曲げしろ − セットバック（脚=高さ−sb, sb=(R+t)tan(θ/2)）。円弧の縁は曲げ線の弧長 = φ·(ρ−sb+曲げしろ/2)。曲げ表に種別 pathflange の行、DXF に BLANK（ブランク外形）と PFBEND（曲げ線）の層が付く。spec は平板（曲げ無し・mould 1本）。外形は spec.plate.outline（点か {arc:[x,y],c:[cx,cy]}。省略=幅W×長さの長方形）。3D は直線の縁だけ（円弧の縁は展開図まで）',
  params:{spec:'板金spec(省略=直近の板金か平板の見本)',pathFlanges:'[{id?,path:[[x,y],...](外形の連続する頂点)か edges:[辺の番号],height:外側の高さmm,angle:度(既定90),radius:内R(既定t),side:"up"|"down"}] 1つのオブジェクトでも可',corners:'[{between:[辺i,辺j]か at:[x,y],type:"open"|"closed"|"overlap"|"miter"|"round",gap,radius,overlapSide:"first"|"second"}]（省略=miter）',build:'bool(既定 true。false=計算だけ)',reset:'bool'},
  example:{pathFlanges:[{edges:[0,1,2,3],height:20}],corners:[{between:[0,1],type:'closed'}],build:false},
  run(p){const spec=smSpecOf(p);if(!p.spec&&(!spec.mould||spec.bends&&spec.bends.length))Object.assign(spec,{name:'平板',params:{t:2,R:2,K:0.4,W:100},mould:[60],bends:[],holes:[]});
    const list=p.pathFlanges===undefined?[]:(Array.isArray(p.pathFlanges)?p.pathFlanges:[p.pathFlanges]);
    if(list.length)spec.pathFlanges=(spec.pathFlanges||[]).concat(list);
    if(p.corners)spec.corners=(spec.corners||[]).concat(Array.isArray(p.corners)?p.corners:[p.corners]);
    const S=window.CK_SM.build(spec);
    if(p.build!==false)buildSheetMetal3D(spec,{reset:p.reset===true});
    return{flatLength:S.flatLength,pathFlanges:S.pathFlanges,corners:S.pfCorners,blankArea:S.blank&&S.blank.area,bends:window.CK_SM.bendTable(S).filter(b=>b.kind==='pathflange'),warnings:S.warnings};}});
reg({id:'sheetmetal.corner',group:'sheetmetal',summary:'パスフランジの角の接合を決める。type: open=すき間 gap を残す（相手の端を t+gap 引く）/ closed=突き合わせて閉じる（t 引く）/ overlap=片方を重ねる（overlapSide の側が t 越えて伸びる）/ miter=斜め接合（既定）/ round=角を丸めた逃げ（半径 radius）。展開図の外形（BLANK 層）と曲げ表に出る。警告: 隙間が板厚未満。spec を省略すると直近の板金へ足す',
  params:{spec:'板金spec(パスフランジ付き)',corners:'[{between:[辺i,辺j]か at:[x,y],type,gap,radius,overlapSide}] 1つでも可',build:'bool(既定 true)',reset:'bool'},
  example:{corners:[{between:[0,1],type:'open',gap:3}],build:false},
  run(p){const spec=smSpecOf(p);spec.corners=(spec.corners||[]).concat(Array.isArray(p.corners)?p.corners:[need(p,'corners')]);
    const S=window.CK_SM.build(spec);if(!S.pathFlanges)throw new Error('パスフランジが無い（先に sheetmetal.pathflange）');
    if(p.build!==false)buildSheetMetal3D(spec,{reset:p.reset===true});
    return{corners:S.pfCorners,blankArea:S.blank.area,warnings:S.warnings};}});
reg({id:'sheetmetal.bead',group:'sheetmetal',summary:'板の平らな面にビード（補強のへこみ・リブ）を付ける。kind: line（直線）/ round（丸い皿）/ rect（台形）。厚みは保ち、面が片側へ膨らむ（外形の寸法は side 側へ depth だけ出る）。展開図には bead 層の輪郭が付き、引き込み ΔL = 断面の弧長 − 幅（ブランクはその分だけ大きい）。穴・曲げ・端・他のビードに近すぎると警告。spec を省略して直近の板金があれば、その体へビードだけを足す',
  params:{spec:'板金spec(省略=直近の板金か見本)',beads:'[{id?,kind:"line"|"round"|"rect",face:面の番号(0〜曲げ数),x:幅方向の位置mm,y:面の始点の角から mm(か yEnd=終点の角から),length:長さmm(line/rect),width:幅mm,depth:深さmm,angle:度(0=幅方向,90=面の進行方向),end:"round"|"flat"(line/rect。既定 flat),side:"out"|"in"(既定 out=外側へ膨らむ)}] 1つのオブジェクトでも可',build:'bool(既定 true。false=計算だけ)',reset:'bool(既定 false)'},
  example:{beads:[{kind:'line',face:2,x:170,y:40,length:80,width:8,depth:1.5,end:'round'}],build:false},
  run(p){const list=Array.isArray(p.beads)?p.beads:[need(p,'beads')];
    const hasBuilt=!p.spec&&typeof sheetMetalBuilt!=='undefined'&&sheetMetalBuilt&&sheetMetalBuilt._place&&bodies.length>0;
    const spec=smSpecOf(p);const before=(spec.beads||[]).length;
    spec.beads=(spec.beads||[]).concat(list);
    const S=window.CK_SM.build(spec);
    if(p.build!==false){
      if(hasBuilt&&p.reset!==true){ // いまの体へ、新しいビードだけを足す（板の置き場所は前回のまま）
        S._place=sheetMetalBuilt._place;
        for(const r of S.beads.slice(before))sheetBead3D(S,r);
        sheetMetalSpec=JSON.parse(JSON.stringify(spec));sheetMetalBuilt=S;refreshLists();refreshSelects();
      }else buildSheetMetal3D(spec,{reset:p.reset===true});
    }
    return Object.assign({added:list.length},smBrief(S));}});
reg({id:'sheetmetal.standards',group:'sheetmetal',readonly:true,summary:'板金の規格ライブラリ（目安の値。各社の金型・設備・材料で違う）。材料（SPCC・SECC・SS400・SUS304・A5052・A1050・C1100: 密度・降伏/引張・Kファクタの既定・最小内R比）・板厚の系列（JIS の呼び 0.4〜6.0 とゲージ）・金型（Vダイ: V幅・最小フランジ・曲げ半径）・曲げの規則（材料×板厚 → 最小内R・最小フランジ長さ・穴から曲げ線/縁/穴との最小距離・曲げ逃げ寸法）を返す。material と thickness を渡すとその組の規則だけ。sheetmetal.build の spec に standard:{material,thickness} を書くと、板厚・K・内R・穴の最小距離の既定を埋める（明示した値が優先）',
  params:{material:'材料名 例 SPCC',thickness:'板厚 mm 例 1.6',innerR:'内R（省略=最小内R）',query:'材料の名前の検索語 例 ステンレス'},example:{material:'SPCC',thickness:1.6},
  run(p){return window.CK_SM.standards(p);}});
reg({id:'sheetmetal.perforate',group:'sheetmetal',summary:'板の面に穴を規則正しく並べる（穴あけ配置）。穴の種類 kind: round(dia)/slot 長穴(w幅・length全長)/rect(w・h)/hex 六角(a=1辺・か dia=角どうし・か across=辺どうし)。angle=向き。配置 pattern: grid(格子 cols×rows・pitchX・pitchY・中心 x,y)/stagger(千鳥=奇数行を半ピッチずらす。六角と組むとハニカム)/circle(円周 中心x,y・radius・count・startAngle)/path(折れ線 points:[[x,y],...]・pitch・count・follow)。領域: region:{x0,x1,y0,y1}（面の座標。x=幅方向・y=面の始点の角から）か margin（面の平らな部分から内側への余白。cols/rows を省くと入るだけ並べる）。曲げ線・縁・既存の穴に近い穴は自動で除き、除いた数と理由（曲げ/縁/穴/領域）を返す（最小距離は keepout:{bend,edge,hole} か spec.standard の規則。既定は曲げ 2.5t+内R・縁 2t・穴どうし 2t）。結果に 数・穴の面積・開口率（穴の総面積/領域の面積）。3D は面ごとに1回の貫通 cut。展開図・DXF（HOLE/WINDOW 層）・曲げ表(md)にも出る。spec を省略すると直近の板金（無ければ見本）に足す',
  params:{spec:'板金spec(省略=直近の板金か見本)',perforations:'[{id?,face:面の番号,kind,dia|w|h|length|a,angle,pattern,cols,rows,pitchX,pitchY,x,y,radius,count,startAngle,points,pitch,follow,region,margin,keepout}] 1つのオブジェクトでも可',clear:'true で spec の穴あけ配置を全部消してから足す',build:'bool(既定 true。false=計算だけ)',reset:'bool(既定 false=今のモデルを消さない)'},
  example:{perforations:[{face:2,kind:'hex',a:3,pattern:'stagger',pitchX:8,pitchY:7,margin:15}],build:false},
  run(p){const spec=smSpecOf(p);if(p.clear)delete spec.perforations;
    const list=p.perforations===undefined?[]:(Array.isArray(p.perforations)?p.perforations:[p.perforations]);
    if(!list.length&&!p.clear&&!(spec.perforations&&spec.perforations.length))need(p,'perforations');
    if(list.length)spec.perforations=(spec.perforations||[]).concat(list);
    const S=window.CK_SM.build(spec);
    if(p.build!==false)buildSheetMetal3D(spec,{reset:p.reset===true});
    return{added:list.length,perforations:S.perforations?window.CK_SM.perfTable(S):[],removedDetail:S.perforations?S.perforations.map(r=>({id:r.id,removed:r.removed,list:r.removedList})):[],perfHoles:S.perfHoles?S.perfHoles.length:0,flatLength:S.flatLength,warnings:S.warnings};}});
reg({id:'sheetmetal.recognize',group:'sheetmetal',readonly:true,summary:'既存の体（B-rep）を板金として認識する。板厚（向かい合う平行面と同軸の円筒の内外）・基準面（いちばん大きい平面）・曲げ（半径・角度・向き・位置）・穴（板を貫く円筒）を読み、板金の spec に直して展開図・曲げ表まで出す（sheetmetal.flat に spec を渡しても同じ）。読めない形（厚みが一様でない塊・曲げ軸が複数方向の箱・曲面など）は reason つきで recognized:false を返す。対象は押し出した断面（L字・コの字・板金の3D・スケッチ→押し出し＋フィレット）で、穴は真円の円筒だけ（64角形の円は読めない）',
  params:{body:'体(省略=選択中。無ければ最後の体)',kFactor:'K係数(既定0.4。展開長にだけ効く)',tol:'寸法の許容mm(既定0.05)',maxThicknessRatio:'板厚/小さい方の寸法の上限(既定0.25。塊を断る)',output:'true で svg・dxf・曲げ表md も返す',name:'spec の名前'},
  example:{body:0},
  run(p){const r=window.__sheetMetalRecognize(p.body,{kFactor:p.kFactor,tol:p.tol,maxThicknessRatio:p.maxThicknessRatio,name:p.name});
    if(!r.recognized)return{recognized:false,reason:r.reason,allReasons:r.allReasons,body:r.body,bodyName:r.bodyName};
    const S=window.CK_SM.build(r.spec),out=Object.assign({},r);delete out.ok;
    out.bendTable=window.CK_SM.bendTable(S);out.holeTable=window.CK_SM.holeTable(S);
    out.notes='板厚・R・曲げ角・穴は体から読んだ値。展開長は K='+r.reading.kFactor+' の曲げしろ式。左面（spec の進行方向の左）は辿る向きで決めるため、元の設計と X・面番号が反転して見えることがある（同じ部品を裏返して読んだもの）';
    if(p.output){out.svg=window.CK_SM.flatSVG(S);out.dxf=window.CK_SM.flatDXF(S);out.md=window.CK_SM.markdown(S);}
    return out;}});
reg({id:'sheetmetal.sweep',group:'sheetmetal',readonly:true,summary:'板金パラメータを振って、壊れる所と展開長の動きを表で返す',params:{param:'名前',values:'[数,...]',spec:''},example:{param:'lenFront',values:[30,48,60]},
  run(p){return{rows:window.CK_SM.sweep(p.spec||window.CK_SM.sampleSpec(),need(p,'param'),need(p,'values'))};}});
// ---- 撮影 ----------------------------------------------------------------------
reg({id:'view.screenshot',group:'view',readonly:true,summary:'見た目を PNG（dataURL）で返す。view: iso|plan|south|bird',params:{view:'iso',scale:'1.0',fit:'true(既定: はみ出す時だけ引いて収める)|false(従来の固定の構図)'},example:{view:'iso'},
  run(p){const c=window.__shotView(p.view||'iso',num(p.scale,1),{fit:p.fit!==false});if(!c)throw new Error('撮れない（表示する体が無い）');return{dataUrl:c.toDataURL('image/png')};}});

// ---- 実行 ------------------------------------------------------------------------
function validateAgainstDef(def,params){
  if(params!==undefined&&(params===null||typeof params!=='object'||Array.isArray(params)))throw new Error('params はオブジェクトで書く');
}
function rollback(snap){
  // 追加されたスケッチを消し、履歴を切り詰めて再計算する（番号の連続も戻す）
  for(let i=sketches.length-1;i>=snap.sketches;i--){try{disposeSketchGroup(sketches[i]);}catch(_){}sketches.splice(i,1);}
  ops.length=snap.ops;historyPos=snap.hist;if(snap.seq!==null&&typeof seq==='number')seq=snap.seq;
  replayOps();
}
async function callOne(id,params,opts){
  const def=REG.get(id);
  if(!def){const near=[...REG.keys()].filter(k=>k.includes(String(id).split('.')[0])).slice(0,6);throw new Error('命令「'+id+'」は無い'+(near.length?'。近い名前: '+near.join(', '):'。CK_CMD.list() で一覧'));}
  validateAgainstDef(def,params);
  const before=snapshot();
  const opsBefore=def.readonly?null:new Set(ops);
  let preSite=null;if(followRefs&&id==='rib'){try{preSite={rib:true,bi:idxOf(bodyOf((params||{}).body))};}catch(_){}}
  else if(followRefs&&id==='feature.web'){try{preSite={web:true,bi:idxOf(bodyOf((params||{}).body)),a:vec(need(params,'a')).toArray()};}catch(_){}}
  else if(followRefs&&FOLLOW_PT_IDS.has(id)){try{const s0=ckHoleSite(params||{},'');preSite={p0:s0.p0.clone(),N:s0.N.clone(),bi:idxOf(s0.b),cyl:s0.cyl||null};}catch(_){}}
  const preBB=(followRefs&&FOLLOW_IDS.has(id))?bodies.map(b=>{try{return new THREE.Box3().setFromObject(b.mesh);}catch(_){return null;}}):null; /*CK-FOLLOW*/
  const result=await def.run(params||{});
  if(opsBefore){ // 1つの命令が積んだ操作は「まとまり」にする（抑制・並べ替えを、穴の道具＋引き算のように一緒に扱うため）
    const added=ops.filter(o=>!opsBefore.has(o));
    if(added.length){const gid='grp-'+String(featureSeq++).padStart(6,'0');for(const o of added){o.group=gid;o.groupLabel=id;}
      if(followRefs&&FOLLOW_IDS.has(id)){try{CK_FOLLOW.attach(id,params||{},added,preBB,preSite);}catch(e){console.warn('追従の設定を付けられない:',e.message);window.__ckFollowErr=e.message;}}}} /*CK-FOLLOW*/
  const out={command:id,ok:true,result:result===undefined?null:result};
  if(!def.readonly)out.delta=bodiesDelta(before);
  return out;
}
const CK_CMD={
  version:'2026-12-15',
  list(filter){const q=filter?String(filter).toLowerCase():'';return[...REG.values()].filter(d=>!q||d.id.toLowerCase().includes(q)||d.summary.includes(q)||d.group===q).map(d=>({id:d.id,group:d.group,summary:d.summary,readonly:!!d.readonly}));},
  describe(id){const d=REG.get(id);if(!d)throw new Error('命令「'+id+'」は無い');return{id:d.id,group:d.group,summary:d.summary,readonly:!!d.readonly,params:d.params,example:d.example};},
  async call(id,params,opts){
    const snap=snapshot();
    try{return await callOne(id,params,opts);}
    catch(e){
      // 失敗したら、この命令が作りかけたものを巻き戻す（半端な状態を残さない）
      const def=REG.get(id);if(def&&!def.readonly&&(ops.length!==snap.ops||sketches.length!==snap.sketches)){try{rollback(snap);}catch(_){}}
      return{command:id,ok:false,error:String(e.message||e)};}
  },
  async batch(cmds,opts){
    opts=opts||{};if(!Array.isArray(cmds)||!cmds.length)throw new Error('commands は1つ以上の配列');
    const snap=snapshot(),results=[];
    for(let i=0;i<cmds.length;i++){
      const c=cmds[i];if(!c||!c.command)throw new Error('commands['+i+'] に command が無い');
      let r;try{r=await callOne(c.command,c.params||{},opts);}catch(e){r={command:c.command,ok:false,error:String(e.message||e)};}
      results.push(Object.assign({index:i},r));
      if(!r.ok){let rolled=false;try{rollback(snap);rolled=true;}catch(_){}
        return{ok:false,failed:{index:i,command:c.command,error:r.error},rolledBack:rolled,results};}
    }
    if(opts.dryRun){try{rollback(snap);}catch(_){}return{ok:true,dryRun:true,rolledBack:true,results,state:{bodies:snap.bodies}};}
    return{ok:true,results,state:{bodies:bodies.length,ops:ops.length,bodyList:bodies.map(bodySummary)}};
  },
  guide(){return GUIDE;}
};
const GUIDE=[
'# CadKit を AI から操作する',
'1. CK_CMD.list() で命令を探す。CK_CMD.describe(id) で入力の形と例を見る。',
'2. 組み立ては batch でまとめて送る。1つでも失敗したら全部巻き戻る（半端な状態が残らない）。dryRun:true で試し打ちできる。',
'3. 形を作る順: sketch.create → extrude(mode:new) → 追加の sketch.create → extrude(mode:cut / union) → fillet / chamfer。',
'4. 面・辺は「点」で指す（[x,y,z]）。狙いは inspect.pick で確かめられる。体の番号は 0 始まり。',
'5. 作ったら必ず確かめる: inspect.bodies（外接箱・面数）、inspect.measure（体積）、view.screenshot（見た目）。「成功した」だけで済ませない。',
'6. 寸法は mm。スケッチの面: floor=XZ(上から見た図)、front=XY、side=YZ。frame で任意の面にも置ける。',
'7. 履歴は history.undo / redo / rebuild。パラメータを変えたら history.rebuild。',
'8. 板金は sheetmetal.* 。外寸（折り目の交点どうしの長さ）が正。',
'8b. 履歴の抑制は history.suppress{index,on}（消さずに外す。体を増やす操作は、後ろに操作があると断る）、並べ替えは history.move。寸法と抑制の組は config.define → config.activate で切り替え、config.table{compare:true} で体積などを比べる。図面の穴の表は drawing.holes。三面図には drawing.threeview の sections（断面ビュー）・details（詳細ビュー）・dimStyle（穴の位置寸法 baseline/chain/ordinate）を渡す。スケッチは sketch.pattern（直線・円形コピー）と sketch.tangentArc（接線円弧）も使える。補助投影・展開図は drawing.threeview / drawing.sheets の aux・flats、複数シートは drawing.sheets、改訂表は drawing.revision_add/list/remove。DXF をスケッチに読むのは sketch.import_dxf。図面の題欄は drawing.template_set（standard/simple/jis と図番などの項目）と drawing.logo_set。drawing.sheets / threeview の dimStyle は断面ビューと補助投影ビュー（斜面に垂直な hole の中心）の寸法にも効く。展開図ビューには曲げ表が付く。3MF・URDF・OBJ・IGES は file.export（format 3mf|urdf|obj|iges）と file.import_3mf / file.import_mesh（STL・OBJ）/ file.import_urdf。スケッチは sketch.offset（線を平行にコピー）と sketch.construction（補助線）が使える。',
'9. 溶接フレームは frame.*。frame.member（断面を軸に沿って押し出す。断面は frame.profiles）→ frame.joint（mitre=留め/cope=T字のくり抜き/butt）→ frame.cap / frame.gusset。帳票は frame.cutlist（長さ・端の角度・質量）と frame.welds（溶接長）。長さは断面の中心線の長さ。',
'10. 図面は drawing.section（平面で切る断面図。ハッチ・全体寸法・穴径・断面積mm2）と drawing.sixview / drawing.threeview。format に svg|dxf|both。DXF は R12・mm・層分け。ファイルにするなら kits-mcp の cadkit_drawing_files。',
'10a. 見本の入力形式で選ぶ。PNG/JPEGの白黒図面は cadkit_trace_drawing(path, dimension_mm, measure) を使う。BezierKit が線の中心をトレースし、CadKit の編集中スケッチに追加する。未編集中は plane に新規作成。正面・側面の共通の高さなら measure="height"。寸法不明は dimension_mm=0 で仮配置（元画像1px＝1mm）。SVG/DXF は cadkit_import で直接読む。実寸の板と丸穴が必要なら BezierKit の板トレースで校正したSVGを読む。3Dモデルからの投影図は drawing.threeview / sixview / section を使う。',
'11. 形を作る命令の残り: loft(スケッチを2つ以上つなぐ)・sweep(断面をパスに沿わせる。断面はパスの始点に垂直な面に)・mirror・pattern(linear/circular)・body.scale・body.duplicate・slice・face.offset・body.blend。穴は hole（point で穴の中心・thread:"M6" で下穴径・type: cbore/csink）、傾けるのは draft、補強板は rib。',
'12. スケッチは sketch.create の図形に ellipse/arc/spline/polygon/slot もある。線の切り落としは sketch.trim、端の延長は sketch.extend（at=[u,v] で場所を指す）。手描きでずれた図形には constraint.auto（水平・垂直・一致・同心・平行・直角・等半径・接線・等長を見つけて足す。円弧の端の一致・接線も。dry:true は候補だけ）。円弧の長さは arclen、角度は arcang（value か expr）、2つの円弧の角度を揃えるのは eqang、等しい長さは eq（円弧も指せる）、線が円弧の端で接するのは coin と tane を組む。拘束は constraint.add（接線 tan・同心 conc・中点 mid・線上 onl・円上 onc・水平/垂直距離 dx/dy・直径 diameter・等半径 eqr も使える）。',
'13. 書き出し・読み込み: file.export(step|stl)・file.import_step。kits-mcp の cadkit_export がファイルに書く。'].join('\n');
window.__occtHas=(n)=>{try{return typeof OCCT!=='undefined'&&!!OCCT&&typeof OCCT[n]==='function';}catch(_){return false;}};
window.__occtProbe=(fn)=>fn(OCCT,bodies);
window.__assemblyMatrices=()=>{const r=assemblyMatrices();const out={};for(const[id,m]of r.matrices)out[id]=m.toArray();return out;}; // 検査用（読むだけ）: 全成分の4x4行列(列優先)
window.__assemblyJointsRef=()=>assemblyJoints; // 検査用
window.__ckSketches=()=>sketches; // 検査用
window.__ckSolveV2=(sk,o)=>solveSketchV2(sk,o); // 本体の solveSketchConstraints から呼ぶ

// ---- 画面からの拘束の確定（クリックで選んだあと）。v2 に切り替え、寸法は値か式を聞く。矛盾なら足さずに知らせる
window.__ckConfirmV2=(sk,type,picks)=>{
  const def=CON_DEFS[type];if(!def)return null;
  const refs=picks.map(r=>(def.circle&&r.pt==='c')?{sh:r.sh,circle:true}:r);
  const c={type,refs},pre=[];
  if(type==='tane'){ // 線と円弧の端点を順にクリック → 線の近い方の端を円弧の端に一致させ、そこで接線にする
    const s=sk.shapes[refs[0].sh],ar=sk.shapes[refs[1].sh];
    if(!s||s.type!=='poly'||refs[0].seg===undefined||!ar||ar.type!=='arc'||!(refs[1].pt===0||refs[1].pt===2))return{message:'端で接線: 線（折れ線の辺）→ 円弧の始点か終点 の順にクリックする'};
    const n=s.pts.length,i=refs[0].seg,j=(i+1)%n,q=refs[1].pt===0?ar.p1:ar.p3,dd=k=>Math.hypot(s.pts[k][0]-q[0],s.pts[k][1]-q[1]);
    const near=dd(i)<=dd(j)?i:j,cr=[{sh:refs[0].sh,pt:near},{sh:refs[1].sh,pt:refs[1].pt}];
    const have=(sk.constraints||[]).some(x=>x.type==='coin'&&x.refs.length===2&&x.refs.every(r=>cr.some(w=>w.sh===r.sh&&w.pt===r.pt)));
    if(!have)pre.push({type:'coin',refs:cr});
  }
  if(def.dim){
    const cur=(()=>{try{
      if(type==='dist'&&refs[0].seg!==undefined){const s=sk.shapes[refs[0].sh],i=refs[0].seg,j=(i+1)%s.pts.length;return Math.hypot(s.pts[j][0]-s.pts[i][0],s.pts[j][1]-s.pts[i][1]);}
      if(type==='arclen'){const g=window.CK_SOLVER.arcOf(sk.shapes[refs[0].sh]);return g.r*Math.abs(g.sw);}
      if(type==='arcang'){const g=window.CK_SOLVER.arcOf(sk.shapes[refs[0].sh]);return Math.abs(g.sw)*180/Math.PI;}
      if(type==='radius'){const s=sk.shapes[refs[0].sh];return s.type==='arc'?window.CK_SOLVER.arcOf(s).r:s.r;}
      if(type==='angle'){return null;}
      if(type==='diameter'){const s=sk.shapes[refs[0].sh];return(s.type==='arc'?window.CK_SOLVER.arcOf(s).r:s.r)*2;}
      if(type==='dx'||type==='dy'){const a=conPt(sk,refs[0]),b=conPt(sk,refs[1]);return type==='dx'?b[0]-a[0]:b[1]-a[1];}
    }catch(_){}return null;})();
    const hint=cur!=null?String(+cur.toFixed(3)):'';
    const ans=window.prompt((def.label+'の値を入れる（数、または式。式の例: W/2 - wall。単位は '+(type==='angle'||type==='arcang'?'度':'mm')+'）'),hint);
    if(ans===null)return{message:def.label+'拘束をやめた'};
    const t=String(ans).trim();if(t==='')return{message:'値が空なのでやめた'};
    if(isFinite(+t))c.value=+t;else c.expr=t;
  }
  const wasV2=sk.solver==='v2',before=JSON.parse(JSON.stringify({shapes:sk.shapes,constraints:sk.constraints||[]}));
  try{
    if(c.expr!==undefined)resolveConstraintValues({constraints:[c]});if(c._exprError)throw new Error('式を読めない: '+c._exprError);
    sk.solver='v2';sk.constraints=sk.constraints||[];for(const q of pre)sk.constraints.push(q);sk.constraints.push(c);
    const r=solveSketchV2(sk);
    if(r.status==='conflict'){sk.constraints=before.constraints;sk.shapes=before.shapes;if(!wasV2)delete sk.solver;return{message:'矛盾して解けないので足さなかった（満たせない拘束: '+r.conflicts.slice(0,3).map(x=>x.type).join('、')+'）'};}
    return{message:def.label+'拘束を足した。'+STATUS_TEXT[r.status]+'（自由度 '+r.dof+'）'};
  }catch(e){sk.constraints=before.constraints;sk.shapes=before.shapes;if(!wasV2)delete sk.solver;return{message:'拘束を足せない: '+e.message};}
};
// 自動拘束（CK_AUTOCON）。手描きでわずかにずれた図形から 一致・水平・垂直・同心・平行・直角・等半径・接線・等長 を見つけて足す。画面のボタンと constraint.auto が共用
window.__ckAutoConstrain=(sk,opts)=>{
  if(!window.CK_AUTOCON)throw new Error('自動拘束の部品（CK_AUTOCON）が読み込まれていない');
  opts=opts||{};
  const r=window.CK_AUTOCON.autoConstrain(sk,opts);
  const base={added:r.added,found:r.found,skipped:r.skipped,message:r.message,dry:!!opts.dry};
  if(opts.dry)return Object.assign({adopted:r.constraints.length,constraints:r.constraints,status:r.status,statusText:STATUS_TEXT[r.status]||r.status,dof:r.dof,dofFree:r.dofFree,applied:false},base);
  if(!r.constraints.length)return Object.assign({adopted:0,status:r.status,statusText:STATUS_TEXT[r.status]||r.status,dof:r.dof,dofFree:r.dofFree,applied:false},base);
  const before=JSON.parse(JSON.stringify({shapes:sk.shapes,constraints:sk.constraints||[]})),wasV2=sk.solver==='v2';
  sk.shapes=r.shapes;sk.solver='v2';sk.constraints=(sk.constraints||[]).concat(r.constraints);
  const s2=solveSketchV2(sk);
  if(s2.status==='conflict'){sk.shapes=before.shapes;sk.constraints=before.constraints;if(!wasV2)delete sk.solver;
    return Object.assign({adopted:0,status:'conflict',statusText:STATUS_TEXT.conflict,applied:false},base,{message:'自動拘束: 解き直したら矛盾したので、何も足さなかった'});}
  return Object.assign({adopted:r.constraints.length,applied:true},base,describeSolve(sk),{statusText:STATUS_TEXT[s2.status]});
};
// 拘束欄の状態表示（自由度・矛盾）
window.__ckConStateText=(sk)=>{
  if(!sk||sk.solver!=='v2'||!sk._solve)return '';
  const r=sk._solve;return '自由度 '+r.dof+'・'+STATUS_TEXT[r.status]+(r.conflicts&&r.conflicts.length?'（'+r.conflicts.slice(0,2).map(c=>c.type).join('、')+'が満たせない）':'');
};
window.CK_CMD=CK_CMD;
// ---- ck3d: SlideKit 向け「3Dイラスト」書き出し（第11波・ck3d v1）-----------------------------------
// 色つきSVG（領域ごとの多角形）・透過PNG・複数モデルのレイアウト。画面と同じ描画（shotRenderer）で色の絵を撮り、
// 別の描画（ボディごとに一意の色・陰影なし・縁のなめらか化なし）でボディの領域を撮り、領域の縁を追跡して多角形にする。
// 画面の状態（カメラ・選択・表示）は変えない（カメラは自前で作る）。
let ck3dIdRenderer=null;
function ck3dViewDir(view){
  const n=(x,y,z)=>new THREE.Vector3(x,y,z).normalize(),up=new THREE.Vector3(0,1,0);
  if(view&&typeof view==='object'){const y=THREE.MathUtils.degToRad(+view.yaw||0),p=THREE.MathUtils.degToRad(Number.isFinite(+view.pitch)?+view.pitch:30);return{dir:n(Math.sin(y)*Math.cos(p),Math.sin(p),Math.cos(y)*Math.cos(p)),up};}
  switch(view||'iso'){
    case 'iso':return{dir:n(-.5,.7071,-.5),up};
    case 'front':return{dir:n(0,0,1),up};case 'back':return{dir:n(0,0,-1),up};
    case 'left':return{dir:n(-1,0,0),up};case 'right':return{dir:n(1,0,0),up};
    case 'top':return{dir:n(0,1,0),up:new THREE.Vector3(0,0,-1)};case 'bottom':return{dir:n(0,-1,0),up:new THREE.Vector3(0,0,1)};
    case 'bird':return{dir:n(.75,.6,.95),up};
  }
  throw new Error('view は iso|front|back|left|right|top|bottom|bird|{yaw,pitch}');
}
function ck3dBodies(sel){
  const vis=bodies.filter(b=>b.mesh&&b.mesh.visible);
  if(sel===undefined||sel===null)return vis;
  const arr=Array.isArray(sel)?sel:[sel];
  return vis.filter((b,i)=>arr.some(s=>typeof s==='number'?bodies.indexOf(b)===s:b.name===s||String(b.name).includes(String(s))));
}
// 1回の撮影。mode 'color'|'id'。list=描くボディ。region=viewOffset（低解像度の座標）
function ck3dShoot(list,cam,w,h,mode,region){
  const keep=new Set(list.map(b=>b.mesh)),hide=[];
  scene.updateMatrixWorld(true);
  const restoreHelp=shotHideHelpers();
  for(const b of bodies)if(!keep.has(b.mesh)&&b.mesh.visible){b.mesh.visible=false;hide.push(b.mesh);}
  const sw=[],idMats=[];
  for(const b of list)b.mesh.traverse(o=>{if(o.isLine||o.isSprite||o.isPoints||o.isLineSegments){if(o.visible){o.visible=false;hide.push(o);}}});
  const bg0=scene.background;scene.background=null;
  // 選択・履歴ハイライトの発光は画面だけの印。書き出しの色には入れない（体の発光色 bodyGlows だけ残す）
  const emi=list.map(b=>b.mesh.material&&b.mesh.material.emissive?[b,b.mesh.material.emissive.getHex()]:null).filter(Boolean);
  if(mode!=='id')for(const[b]of emi)b.mesh.material.emissive.setHex(bodyGlows[b.colorIdx]||0x000000);
  let r2;
  if(mode==='id'){
    r2=ck3dIdRenderer||(ck3dIdRenderer=new THREE.WebGLRenderer({antialias:false,alpha:false,preserveDrawingBuffer:true}));
    r2.setPixelRatio(1);r2.setSize(w,h,false);r2.setClearColor(0x000000,1);
    list.forEach((b,i)=>{const id=i+1,m=new THREE.ShaderMaterial({uniforms:{c:{value:new THREE.Vector3((id&255)/255,((id>>8)&255)/255,0)}},vertexShader:'void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',fragmentShader:'uniform vec3 c;void main(){gl_FragColor=vec4(c,1.0);}',side:THREE.DoubleSide});idMats.push(m);
      b.mesh.traverse(o=>{if(o.isMesh&&o.material){sw.push([o,o.material]);o.material=m;}});});
  }else{
    r2=shotRenderer||(shotRenderer=new THREE.WebGLRenderer({antialias:true,alpha:true,preserveDrawingBuffer:true,stencil:true}));
    r2.setPixelRatio(1);r2.setSize(w,h,false);
    r2.outputColorSpace=renderer.outputColorSpace;r2.toneMapping=renderer.toneMapping;r2.toneMappingExposure=renderer.toneMappingExposure;r2.shadowMap.enabled=renderer.shadowMap.enabled;r2.shadowMap.type=renderer.shadowMap.type;
    r2.setClearColor(0x000000,0);
  }
  if(region){cam.setViewOffset(region.fw,region.fh,region.x,region.y,region.w,region.h);}else cam.clearViewOffset();
  cam.updateProjectionMatrix();
  try{r2.render(scene,cam);
    const c=document.createElement('canvas');c.width=w;c.height=h;const ctx=c.getContext('2d',{willReadFrequently:true});ctx.drawImage(r2.domElement,0,0);
    return{canvas:c,data:ctx.getImageData(0,0,w,h).data};
  }finally{
    for(const[o,m]of sw)o.material=m;
    for(const[b,h]of emi)b.mesh.material.emissive.setHex(h);
    ;for(const m of idMats)m.dispose();
    for(const o of hide)o.visible=true;scene.background=bg0;restoreHelp();
  }
}
function ck3dCamera(list,view){
  const bb=new THREE.Box3();for(const b of list)bb.expandByObject(b.mesh);
  if(bb.isEmpty())throw new Error('描く体が無い（表示する体が無い）');
  const c=bb.getCenter(new THREE.Vector3()),R=bb.getSize(new THREE.Vector3()).length()/2||1,vd=ck3dViewDir(view);
  const fov=20,dist=R/Math.sin(THREE.MathUtils.degToRad(fov/2))*1.05;
  const cam=new THREE.PerspectiveCamera(fov,1,Math.max(.01,dist-R*1.2),dist+R*1.5);
  cam.position.copy(c).addScaledVector(vd.dir,dist);cam.up.copy(vd.up);cam.lookAt(c);cam.updateMatrixWorld(true);
  return{cam,bb,center:c,R,dir:vd.dir};
}
// 低解像度のIDで物体の外接（画素）を測り、ぴったり囲む撮影の範囲を返す
function ck3dFrame(list,cam,pad){
  const L=1024,s=ck3dShoot(list,cam,L,L,'id',null),d=s.data;let x0=L,y0=L,x1=-1,y1=-1;
  for(let y=0;y<L;y++)for(let x=0;x<L;x++){const i=(y*L+x)*4;if(d[i]||d[i+1]){if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;}}
  if(x1<0)throw new Error('何も写らない');
  x0-=1;y0-=1;x1+=2;y1+=2;let w=x1-x0,h=y1-y0;
  if(pad){const p=Math.round(pad*Math.max(w,h));x0-=p;y0-=p;w+=2*p;h+=2*p;}
  return{fw:L,fh:L,x:x0,y:y0,w,h};
}
function ck3dOut(frame,width){const k=width/Math.max(frame.w,frame.h);return{W:Math.max(2,Math.round(frame.w*k)),H:Math.max(2,Math.round(frame.h*k))};}
// ---- 輪郭の追跡
function ck3dTrace(lab,W,H,bx0,by0,bx1,by1,test){
  // test(i)=その画素が領域か。画素の縁を辿って閉じた輪をつくる（時計回り=外側、反時計=穴）
  const V=W+1,out=new Map(),add=(a,b)=>{const k=a;let l=out.get(k);if(!l)out.set(k,l=[]);l.push(b);};
  for(let y=by0;y<=by1;y++)for(let x=bx0;x<=bx1;x++){
    const i=y*W+x;if(!test(i))continue;
    if(y===0||!test(i-W))add(y*V+x,y*V+x+1);
    if(x===W-1||!test(i+1))add(y*V+x+1,(y+1)*V+x+1);
    if(y===H-1||!test(i+W))add((y+1)*V+x+1,(y+1)*V+x);
    if(x===0||!test(i-1))add((y+1)*V+x,y*V+x);
  }
  const loops=[];
  for(const[start,l0]of out){
    while(l0.length){
      const pts=[];let cur=start,nxt=l0.pop();pts.push([cur%V,(cur/V)|0]);
      let guard=0;
      while(nxt!==start&&guard++<4e6){
        pts.push([nxt%V,(nxt/V)|0]);const l=out.get(nxt);if(!l||!l.length)break;
        // 分かれ道では右へ曲がる側を取る（輪が交差しにくい）
        let pick=l.length-1;if(l.length>1){const px=pts[pts.length-2],cx=pts[pts.length-1];const dx=cx[0]-px[0],dy=cx[1]-px[1];
          for(let q=0;q<l.length;q++){const n=l[q],ex=(n%V)-cx[0],ey=((n/V)|0)-cx[1];if(dx*ey-dy*ex>0){pick=q;break;}}}
        cur=nxt;nxt=l.splice(pick,1)[0];
      }
      loops.push(pts);
    }
  }
  return loops;
}
function ck3dSimplify(pts,eps){
  // 同じ向きの連続を畳んでから、閉じた輪の Douglas-Peucker
  const q=[];for(let i=0;i<pts.length;i++){const a=pts[(i+pts.length-1)%pts.length],b=pts[i],c=pts[(i+1)%pts.length];if((b[0]-a[0])*(c[1]-b[1])-(b[1]-a[1])*(c[0]-b[0])!==0)q.push(b);}
  if(q.length<3)return q;
  const dp=(a,b,keep)=>{ // a..b の間（両端を含まない）の最遠点
    let md=-1,mi=-1;const ax=q[a][0],ay=q[a][1],bx=q[b%q.length][0],by=q[b%q.length][1],dx=bx-ax,dy=by-ay,L=Math.hypot(dx,dy)||1;
    for(let i=a+1;i<b;i++){const p=q[i%q.length],d=Math.abs((p[0]-ax)*dy-(p[1]-ay)*dx)/L;if(d>md){md=d;mi=i;}}
    if(md>eps){keep.add(mi%q.length);dp(a,mi,keep);dp(mi,b,keep);}
  };
  // 最遠の2点で割って閉じた輪を2本の線にする
  let i0=0,j0=0,best=-1;for(let i=1;i<q.length;i++){const d=(q[i][0]-q[0][0])**2+(q[i][1]-q[0][1])**2;if(d>best){best=d;j0=i;}}
  const keep=new Set([0,j0]);dp(0,j0,keep);dp(j0,q.length,keep);
  return[...keep].sort((a,b)=>a-b).map(i=>q[i]);
}
function ck3dArea(p){let s=0;for(let i=0;i<p.length;i++){const a=p[i],b=p[(i+1)%p.length];s+=a[0]*b[1]-b[0]*a[1];}return s/2;}
// ---- 色の段（3次元 k-means）
function ck3dQuant(px,K,merge,chroma){
  const n=px.length/3;if(!n)return[];
  const lum=i=>.299*px[i*3]+.587*px[i*3+1]+.114*px[i*3+2],step=Math.max(1,Math.floor(n/3000)),idx=[];for(let i=0;i<n;i+=step)idx.push(i);
  idx.sort((a,b)=>lum(a)-lum(b));
  let k=Math.max(1,Math.min(K,idx.length)),C=[];for(let j=0;j<k;j++){const i=idx[Math.min(idx.length-1,Math.floor((j+.5)/k*idx.length))];C.push([px[i*3],px[i*3+1],px[i*3+2]]);}
  let S=null;
  for(let it=0;it<8;it++){
    S=C.map(()=>[0,0,0,0]);
    for(const i of idx){let bj=0,bd=1e9;for(let j=0;j<C.length;j++){const d=(px[i*3]-C[j][0])**2+(px[i*3+1]-C[j][1])**2+(px[i*3+2]-C[j][2])**2;if(d<bd){bd=d;bj=j;}}const s=S[bj];s[0]+=px[i*3];s[1]+=px[i*3+1];s[2]+=px[i*3+2];s[3]++;}
    C=C.map((c,j)=>S[j][3]?[S[j][0]/S[j][3],S[j][1]/S[j][3],S[j][2]/S[j][3]]:c);
  }
  // flat（chroma）: 明暗だけが違う段は1色にまとめる（色みの比 r:g:b が近いもの）。縞・塗り分けのように色みが違う所は残す（第12波・土蜘蛛の縞が消えた）
  if(chroma){let W=C.map((c,j)=>S[j][3]);const cr=c=>{const t=c[0]+c[1]+c[2]+30;return[(c[0]+10)/t,(c[1]+10)/t,(c[2]+10)/t];};
    let ch2=true;while(ch2&&C.length>1){ch2=false;for(let a=0;a<C.length&&!ch2;a++)for(let b=a+1;b<C.length;b++){const p=cr(C[a]),q=cr(C[b]);if(Math.hypot(p[0]-q[0],p[1]-q[1],p[2]-q[2])<chroma){const wa=W[a]||1,wb=W[b]||1;C[a]=C[a].map((v,k2)=>(v*wa+C[b][k2]*wb)/(wa+wb));W[a]=wa+wb;C.splice(b,1);W.splice(b,1);ch2=true;break;}}}
    return C.sort((a,b)=>(.299*a[0]+.587*a[1]+.114*a[2])-(.299*b[0]+.587*b[1]+.114*b[2]));}
  // 近い色はまとめる
  let ch=true;while(ch&&C.length>1){ch=false;for(let a=0;a<C.length&&!ch;a++)for(let b=a+1;b<C.length;b++){if(Math.hypot(C[a][0]-C[b][0],C[a][1]-C[b][1],C[a][2]-C[b][2])<merge){C[a]=C[a].map((v,q)=>(v+C[b][q])/2);C.splice(b,1);ch=true;break;}}}
  return C.sort((a,b)=>(.299*a[0]+.587*a[1]+.114*a[2])-(.299*b[0]+.587*b[1]+.114*b[2]));
}
const ck3dHex=c=>'#'+c.map(v=>Math.max(0,Math.min(255,Math.round(v))).toString(16).padStart(2,'0')).join('');
// 本体: 領域と色の段を作る。返り値 {W,H,layers:[{body,fill,loops}],outline:[loops],shapes,...}
function ck3dBuild(o){
  const list=ck3dBodies(o.bodies),style=['cel','flat','shaded'].includes(o.style)?o.style:'cel',margin=Number.isFinite(+o.margin)?+o.margin:.06;
  const maxShapes=Math.max(2,Math.floor(o.maxShapes||600)),width=Math.max(200,Math.min(3000,Math.floor(o.width||1000)));
  const TM={},tk=(k,t)=>{TM[k]=Math.round(performance.now()-t);return performance.now();};let T=performance.now();
  const {cam,bb}=ck3dCamera(list,o.view||'iso'),frame=ck3dFrame(list,cam,0),{W,H}=ck3dOut(frame,width);T=tk('frame',T);
  const region={fw:frame.fw,fh:frame.fh,x:frame.x,y:frame.y,w:frame.w,h:frame.h};
  const idS=ck3dShoot(list,cam,W,H,'id',region);T=tk('shootId',T);const colS=ck3dShoot(list,cam,W,H,'color',region);T=tk('shootColor',T);const id=idS.data,cd=colS.data;
  const lab=new Uint16Array(W*H);let x0=W,y0=H,x1=-1,y1=-1;
  const binfo=list.map(()=>({n:0,x0:W,y0:H,x1:-1,y1:-1}));
  for(let y=0;y<H;y++)for(let x=0;x<W;x++){const p=y*W+x,i=p*4,v=id[i]|(id[i+1]<<8);if(!v||v>list.length)continue;
    lab[p]=v;const b=binfo[v-1];b.n++;if(x<b.x0)b.x0=x;if(x>b.x1)b.x1=x;if(y<b.y0)b.y0=y;if(y>b.y1)b.y1=y;
    if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y;}
  if(x1<0)throw new Error('何も写らない');
  const pxByBody=list.map((b,j)=>{const inf=binfo[j];return inf.n?new Float32Array(inf.n*3):null;}),idxByBody=list.map((b,j)=>binfo[j].n?new Int32Array(binfo[j].n):null),fillN=list.map(()=>0);
  T=tk('scan',T);
  for(let p=0;p<W*H;p++){const v=lab[p];if(!v)continue;const arr=pxByBody[v-1],k=fillN[v-1]++,i=p*4;arr[k*3]=cd[i];arr[k*3+1]=cd[i+1];arr[k*3+2]=cd[i+2];idxByBody[v-1][k]=p;}
  T=tk('gather',T);
  const ladder=style==='flat'?[4,1]:style==='cel'?[4,3,2,1]:[8,5,3,2,1],merge=style==='shaded'?5:12;
  let plan=null,levelUsed=0;
  for(const K of ladder){
    const pl=list.map((b,j)=>pxByBody[j]?ck3dQuant(pxByBody[j],K,merge,style==='flat'&&K>1?.1:0):[]);T=tk('kmeans'+K,T);
    const count=pl.reduce((s,c)=>s+c.length,0);plan=pl;levelUsed=K;if(count<=maxShapes-1)break;
  }
  let fallback=null,count=plan.reduce((s,c)=>s+c.length,0),dropped=0;
  if(count>maxShapes-1){ // 小さい体から落とす（落とす面積が 3% 以内なら）
    const order=list.map((b,j)=>j).filter(j=>plan[j].length).sort((a,b)=>binfo[a].n-binfo[b].n),tot=binfo.reduce((s,b)=>s+b.n,0);let areaDrop=0;
    for(const j of order){if(count<=maxShapes-1)break;areaDrop+=binfo[j].n;count-=plan[j].length;plan[j]=[];dropped++;}
    if(areaDrop/tot>.03||count>maxShapes-1)fallback='png';
  }
  // 深さ（遠い順）
  const depth=list.map(b=>new THREE.Box3().setFromObject(b.mesh).getCenter(new THREE.Vector3()).sub(cam.position).dot(cam.getWorldDirection(new THREE.Vector3())));
  const order=list.map((b,j)=>j).sort((a,b)=>depth[b]-depth[a]),layers=[],outline=[],eps=Math.max(.6,width/1600),lv=new Uint8Array(W*H);T=tk('plan',T);
  if(!fallback)for(const j of order){
    const C=plan[j];if(!C.length)continue;const inf=binfo[j],px=pxByBody[j],lvl=new Uint8Array(inf.n);
    // 画素ごとの段（最も近い色）
    for(let k=0;k<inf.n;k++){let bj=0,bd=1e9;for(let q=0;q<C.length;q++){const d=(px[k*3]-C[q][0])**2+(px[k*3+1]-C[q][1])**2+(px[k*3+2]-C[q][2])**2;if(d<bd){bd=d;bj=q;}}lvl[k]=bj;}
    const ib=idxByBody[j];for(let k=0;k<inf.n;k++)lv[ib[k]]=lvl[k]+1;
    for(let q=0;q<C.length;q++){
      const t=q+1,loops=ck3dTrace(lab,W,H,inf.x0,inf.y0,inf.x1,inf.y1,i=>lab[i]===j+1&&lv[i]>=t).map(l=>ck3dSimplify(l,eps)).filter(l=>l.length>=3&&Math.abs(ck3dArea(l))>=4);
      if(loops.length)layers.push({body:list[j].name||('body'+j),fill:ck3dHex(C[q]),loops});
      if(q===0)for(const l of loops)outline.push(l);
    }
  }
  T=tk('trace',T);const px0=x0,py0=y0,tw=x1-x0+1,th=y1-y0+1,pad=margin*Math.max(tw,th);
  return{list,view:o.view||'iso',style,margin,W:tw+2*pad,H:th+2*pad,ox:pad-px0,oy:pad-py0,tw,th,layers,outline,shapes:layers.length+(outline.length?1:0),
    size_mm:(()=>{const s=bb.getSize(new THREE.Vector3());return[s.x,s.y,s.z].map(v=>+v.toFixed(2));})(),bbox_mm:{min:bb.min.toArray().map(v=>+v.toFixed(2)),max:bb.max.toArray().map(v=>+v.toFixed(2))},
    fallback,levelUsed,dropped,width,frame,cam,tm:TM,nbodies:list.length,rw:W,rh:H,tx0:px0,ty0:py0};
}
function ck3dPath(loops,tx,ty,s){return loops.map(l=>'M'+l.map(p=>(+(p[0]*s+tx).toFixed(1))+' '+(+(p[1]*s+ty).toFixed(1))).join('L')+'Z').join('');}
const ck3dEsc=t=>String(t).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
// SVG を撮ったカメラ（第13波）: 3D の初期カメラと、viewBox が正方形の画角のどこを切り取ったか（crop は画角の割合）
function ck3dSvgCam(r){const F=r.frame,k=r.rw/F.w,cx=(F.x+(-r.ox)/k)/F.fw,cy=(F.y+(-r.oy)/k)/F.fh;
  return ck3dCamInfo(r.list,r.view,{x:+cx.toFixed(5),y:+cy.toFixed(5),w:+(r.W/k/F.fw).toFixed(5),h:+(r.H/k/F.fh).toFixed(5)});}
function ck3dSvg(r,o){
  const outline=o.outline!==false,sw=Math.max(1,r.width/500),W=+r.W.toFixed(1),H=+r.H.toFixed(1);
  let project=null,pb=0;try{const t=JSON.stringify(projectData());pb=t.length;if(t.length<=1.5e6)project=t;}catch(_){}
  const meta={v:1,view:r.view,style:r.style,margin:r.margin,size_mm:r.size_mm,bbox_mm:r.bbox_mm,shapes:r.shapes,project:o.noProject?null:project,projectBytes:pb,cam:ck3dSvgCam(r)};
  let s='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+W+' '+H+'" width="'+W+'" height="'+H+'" data-ck3d="1">\n<metadata id="cadkit3d">'+ck3dEsc(JSON.stringify(meta))+'</metadata>\n<g id="ck-fill">\n';
  for(const L of r.layers)s+='<path fill="'+L.fill+'" stroke="'+L.fill+'" stroke-width="0.6" stroke-linejoin="round" d="'+ck3dPath(L.loops,r.ox,r.oy,1)+'" data-body="'+ck3dEsc(L.body)+'"/>\n';
  s+='</g>\n<g id="ck-line" fill="none" stroke="#2a2a2a" stroke-width="'+(+sw.toFixed(2))+'" stroke-linejoin="round" stroke-linecap="round">\n';
  if(outline&&r.outline.length)s+='<path d="'+ck3dPath(r.outline,r.ox,r.oy,1)+'"/>\n';
  return s+'</g>\n</svg>';
}
function ck3dPng(o){
  const list=ck3dBodies(o.bodies),margin=Number.isFinite(+o.margin)?+o.margin:.06,width=Math.max(100,Math.min(4000,Math.floor(o.width||1000)));
  const {cam}=ck3dCamera(list,o.view||'iso'),tight=ck3dFrame(list,cam,0),pf=ck3dFrame(list,cam,margin),{W,H}=ck3dOut(pf,width);
  const s=ck3dShoot(list,cam,W,H,'color',pf);return{png:s.canvas.toDataURL('image/png'),w:W,h:H,frame:pf,tight};
}
reg({id:'export.svg_color',group:'export',readonly:true,summary:'いまの体を、見えている色のまま色つきSVG（イラスト調）にする。物体にぴったり切り取った viewBox（margin は割合）・背景なし・#ck-fill（塗り。後ろ→前）と #ck-line（輪郭線）。図形が maxShapes を超える時は段を減らし、それでも超えたら fallback:"png" を返す。スライド用（SlideKit の「3Dイラスト」）',
  params:{view:'iso(既定)|front|back|left|right|top|bottom|bird|{yaw,pitch}',style:'cel(既定・3〜4段)|flat(1色)|shaded(6〜8段)',margin:'余白の割合（既定0.06）',outline:'輪郭線 true(既定)|false',bodies:'対象の体（名前の一部か番号の配列。既定=表示中の全部）',maxShapes:'図形数の上限（既定600）',width:'描く長辺の画素（既定1000）'},example:{view:'iso',style:'cel'},
  run(p){const t0=performance.now();const r=ck3dBuild(p);
    if(r.fallback){const png=ck3dPng(p);return{fallback:'png',png:png.png,w:png.w,h:png.h,view:r.view,style:r.style,shapes:r.shapes,size_mm:r.size_mm,ms:Math.round(performance.now()-t0)};}
    const svg=ck3dSvg(r,p);return{svg,cam:ck3dSvgCam(r),w:+r.W.toFixed(1),h:+r.H.toFixed(1),view:r.view,style:r.style,margin:r.margin,shapes:r.shapes,size_mm:r.size_mm,bbox_mm:r.bbox_mm,levels:r.levelUsed,bytes:svg.length,tm:r.tm,nbodies:r.nbodies,ms:Math.round(performance.now()-t0)};}});
// ---- ck3d: 色を頂点色に焼き込んだ GLB（第13波・スライドショーで回せる3D の元）-----------------------------------
// 画面の撮影に頼らず、メッシュの頂点ごとに色を求める: 体の色(material.color)×頂点色、塗り分けシェーダ(tinRobotTone)は
// 線画と同じ式 LINE_TONE_S を CPU で評価して三角形を境で切る（境がにじまない）、範囲塗りは子メッシュ（塗り分け）をそのまま、
// 発光は bodyGlows を足す（選択・履歴の印の発光は入れない）。COLOR_0 は RGBA の UNSIGNED_BYTE（normalized）・sRGB の値で書く（PROTOCOL 第13波）。
function ck3dCamInfo(list,view,frameCrop){
  const {cam,bb,center,dir}=ck3dCamera(list,view||'iso');
  return{yaw:+THREE.MathUtils.radToDeg(Math.atan2(dir.x,dir.z)).toFixed(3),pitch:+THREE.MathUtils.radToDeg(Math.asin(Math.max(-1,Math.min(1,dir.y)))).toFixed(3),
    fov:cam.fov,dist:+cam.position.distanceTo(center).toFixed(3),target:center.toArray().map(v=>+v.toFixed(3)),up:cam.up.toArray().map(v=>+v.toFixed(4)),
    position:cam.position.toArray().map(v=>+v.toFixed(3)),near:+cam.near.toFixed(3),far:+cam.far.toFixed(3),bbox:[bb.min.toArray().map(v=>+v.toFixed(3)),bb.max.toArray().map(v=>+v.toFixed(3))],
    ...(frameCrop?{crop:frameCrop}:{})};
}
function ck3dToneFields(mesh){
  const tone=mesh.userData&&mesh.userData.tone,S=tone&&typeof LINE_TONE_S!=='undefined'&&LINE_TONE_S[tone.kind];if(!S)return null;
  const op=tone.opt||{},o={AB:op.ab||[0,0,0,1],Y:op.y||0,K:op.k||[0,0,0],E:op.e||[0,1,0]},U=mesh.material&&mesh.material.userData&&mesh.material.userData.toneU;
  const C=k=>U&&U[k]&&U[k].value&&U[k].value.isColor?U[k].value.clone():null; // 実行中に palette が変えた色（uniform）を優先
  const col={a:C('tA')||new THREE.Color(op.a),b:C('tB')||new THREE.Color(op.b),c:C('tC')||new THREE.Color(op.c||op.b),d:C('tD')||new THREE.Color(op.d||'#15171c')};
  const fields=[];if(op.m){const M=op.m;fields.push([p=>Math.min(p.z*10,M[2]-Math.hypot(p.x-M[0],p.y-M[1])),'d']);}
  if(tone.kind==='rocket')fields.push([p=>60.7-p.y,'c']);fields.push([p=>S(p,o),'a']);
  return{fields,col};
}
// 1つのメッシュ（体の本体か子の塗り分け）を、世界座標の三角形の切れ端（位置・法線・線形の色）にする
function ck3dTexSampler(mesh,pre){
  const m=mesh.material;let map=m&&m.map,img=map&&map.image;
  if((!img||!(img.width>0))&&pre){map=pre;img=pre.image;} // 絵の読み込みが画面でまだ終わっていない時は、先に読んでおいた絵を使う
  if(!img||!(img.width>0))return null;
  const S=64,c=document.createElement('canvas');c.width=c.height=S;const x=c.getContext('2d',{willReadFrequently:true});try{x.drawImage(img,0,0,S,S);}catch(_){return null;}
  const d=x.getImageData(0,0,S,S).data;map.updateMatrix();const q=new THREE.Vector2();
  return(u,v)=>{q.set(u,v);map.transformUv(q);const px=Math.max(0,Math.min(S-1,Math.floor(q.x*S))),py=Math.max(0,Math.min(S-1,Math.floor(q.y*S))),i=(py*S+px)*4;
    return new THREE.Color().setRGB(d[i]/255,d[i+1]/255,d[i+2]/255,THREE.SRGBColorSpace);};
}
// 絵のある三角形: 絵の上で 1/24 より細かくなるまで割り、各頂点で絵の色を拾う（色＝体の色×絵の色＋発光）
function ck3dTexTri(tri,tex,lerp,out,glow){
  const L=(a,b)=>Math.hypot(a.u-b.u,a.v-b.v),span=Math.max(L(tri[0],tri[1]),L(tri[1],tri[2]),L(tri[2],tri[0])),N=Math.max(1,Math.min(24,Math.ceil(span*24)));
  const P=(i,j)=>{const a=i/N,b=j/N;const A=lerp(tri[0],tri[1],a),B=lerp(A,tri[2],b/(1-a||1));return B;}; // 三角形の中の格子点（重心座標 a,b）
  const pt=(i,j)=>{const k=N-i-j,w0=k/N,w1=i/N,w2=j/N,A=tri[0],B=tri[1],C=tri[2];
    const v={w:A.w.clone().multiplyScalar(w0).addScaledVector(B.w,w1).addScaledVector(C.w,w2),n:A.n.clone().multiplyScalar(w0).addScaledVector(B.n,w1).addScaledVector(C.n,w2).normalize(),
      c:A.c.clone().multiplyScalar(w0).add(B.c.clone().multiplyScalar(w1)).add(C.c.clone().multiplyScalar(w2)),u:A.u*w0+B.u*w1+C.u*w2,v:A.v*w0+B.v*w1+C.v*w2};
    v.c.multiply(tex(v.u,v.v));if(glow)v.c.add(glow);return v;};
  for(let i=0;i<N;i++)for(let j=0;j<N-i;j++){const a=pt(i,j),b=pt(i+1,j),c=pt(i,j+1);out.push(a.w,a.n,a.c,b.w,b.n,b.c,c.w,c.n,c.c);
    if(i+j<N-1){const d=pt(i+1,j+1);out.push(b.w,b.n,b.c,d.w,d.n,d.c,c.w,c.n,c.c);}}
}
// 体の発光: bodyGlows があればそれ、無ければ材質の発光（目・口の光、メーターの光）。選択・履歴・なぞりの印の発光（0x6e5316・0x9a7420）は入れない
function ck3dGlowOf(b,m){
  if(b.mesh.userData&&b.mesh.userData.fx==='meter')return new THREE.Color('#3fe07a');
  if(bodyGlows[b.colorIdx]){const g=new THREE.Color(bodyGlows[b.colorIdx]);if(g.r+g.g+g.b>1e-6)return g;} // 胸のメーターの光: 明滅の明るい時の色（画面・SVG の撮影で見える色に近い）
  const bm=bodyMaterials[b.colorIdx];if(bm&&bm.emissive&&bm.emissive!=='#000000'){const g=new THREE.Color(bm.emissive);if(g.r+g.g+g.b>1e-6)return g;} // 材質の表の発光（メーターの光 #1a7a3e。画面では描く直前に明滅させている）
  const e=m&&m.emissive;if(!e)return null;const h=e.getHex();if(h===0x6e5316||h===0x9a7420||h===0)return null;return e.clone().multiplyScalar(m.emissiveIntensity??1);
}
// 発光は光を受けずに光る色だが、頂点色はビューアで光を掛けられる（正面の面で約0.5倍）。暗く沈まないよう、焼き込む発光を2倍にする（第13波・目と胸の光）
const CK3D_GLOW_GAIN=2;
function ck3dMeshTris(mesh,glow,out){
  const g=mesh.geometry,pos=g&&g.getAttribute('position');if(!pos)return;
  if(!g.getAttribute('normal'))g.computeVertexNormals();
  const nor=g.getAttribute('normal'),vc=mesh.material&&mesh.material.vertexColors?g.getAttribute('color'):null,idx=g.getIndex();
  const base=(mesh.material&&mesh.material.color?mesh.material.color.clone():new THREE.Color(1,1,1));
  const tf=ck3dToneFields(mesh);let rest=g.getAttribute('restPos');if(!rest||rest.count!==pos.count)rest=pos;
  // 絵（map）: 胸のメーターの光のような絵の色を、頂点で拾う。三角形を絵の上で細かく割ってから拾う（大きな三角形の頂点だけだと縁の色しか出ない・第13波）
  const tex=ck3dTexSampler(mesh,mesh.userData&&mesh.userData.__ck3dTex),uvA=tex&&g.getAttribute('uv');
  mesh.updateMatrixWorld(true);const M=mesh.matrixWorld,N=new THREE.Matrix3().getNormalMatrix(M);
  const nT=idx?idx.count/3:pos.count/3,vi=k=>idx?idx.getX(k):k;
  const V=i=>{const w=new THREE.Vector3().fromBufferAttribute(pos,i).applyMatrix4(M),n=new THREE.Vector3().fromBufferAttribute(nor,i).applyMatrix3(N).normalize();
    const c=base.clone();if(vc)c.multiply(new THREE.Color(vc.getX(i),vc.getY(i),vc.getZ(i)));return{w,n,c,r:{x:rest.getX(i),y:rest.getY(i),z:rest.getZ(i)},...(uvA?{u:uvA.getX(i),v:uvA.getY(i)}:{})};};
  const lerp=(P,Q,t)=>({w:P.w.clone().lerp(Q.w,t),n:P.n.clone().lerp(Q.n,t).normalize(),c:P.c.clone().lerp(Q.c,t),r:{x:P.r.x+(Q.r.x-P.r.x)*t,y:P.r.y+(Q.r.y-P.r.y)*t,z:P.r.z+(Q.r.z-P.r.z)*t}});
  const clip=(poly,f)=>{const a=[],b=[];for(let i=0;i<poly.length;i++){const P=poly[i],Q=poly[(i+1)%poly.length],fp=f(P.r),fq=f(Q.r);(fp>0?a:b).push(P);if((fp>0)!==(fq>0)){const X=lerp(P,Q,fp/(fp-fq));a.push(X);b.push(X);}}return[a,b];};
  const emit=(poly,mul)=>{for(let i=1;i+1<poly.length;i++)for(const v of[poly[0],poly[i],poly[i+1]]){const c=mul?v.c.clone().multiply(mul):v.c.clone();if(glow)c.add(glow);out.push(v.w,v.n,c);}};
  for(let t=0;t<nT;t++){let tri=[V(vi(3*t)),V(vi(3*t+1)),V(vi(3*t+2))];
    if(uvA){ck3dTexTri(tri,tex,lerp,out,glow);continue;}
    if(!tf){emit(tri,null);continue;}
    for(const[f,label]of tf.fields){if(tri.length<3)break;const[a,b]=clip(tri,f);if(a.length>=3)emit(a,tf.col[label]);tri=b;}
    if(tri.length>=3)emit(tri,tf.col.b);}
}
const ck3dSrgb8=v=>Math.max(0,Math.min(255,Math.round(THREE.ColorManagement?new THREE.Color(v,v,v).convertLinearToSRGB().r*255:Math.pow(Math.max(0,v),1/2.2)*255)));
function ck3dGlb(o){
  const t0=performance.now(),list=ck3dBodies(o.bodies);if(!list.length)throw new Error('描く体が無い（表示する体が無い）');
  const maxTri=Math.max(1000,Math.floor(o.maxTriangles||200000));
  scene.updateMatrixWorld(true);
  // 体ごとに三角形を集める（世界座標・mm・Y上）
  let parts=[],bakedTone=0;
  let droppedGlass=0;
  // 半透明のガラスの奥にある体（目・口・顔の奥）は、ガラスの色を不透明度の割合で重ねた色にする（画面でガラス越しに見える色）
  const glass=list.filter(b=>{const mm=b.mesh.material;return mm&&mm.transparent&&(mm.opacity??1)<=0.6&&(mm.opacity??1)>=0.02&&o.glass!=='keep';})
    .map(b=>({bb:new THREE.Box3().setFromObject(b.mesh).expandByScalar(.5),c:b.mesh.material.color.clone(),a:b.mesh.material.opacity??1}));
  for(const b of list){
    const soup=[];let opa=1;
    b.mesh.traverse(m=>{if(!m.isMesh||!m.visible||m.isInstancedMesh)return;let q=m;while(q&&q!==b.mesh){if(!q.visible)return;q=q.parent;}const mm=m.material;if(mm&&(mm.visible===false||mm.colorWrite===false||(mm.transparent&&(mm.opacity??1)<0.02)))return;
      if(m!==b.mesh&&mm&&mm.side===THREE.BackSide)return; // 外形線の殻（裏面だけ描く黒い殻）は GLB に入れない（両面で描くと体が黒く覆われた・第13波）
      // 半透明のガラス（鞠の童の顔パネル 不透明度0.5 など）は入れない: 頂点色だけのビューアでは不透明に描かれ、奥の目・口を黒く隠した（第13波）。奥の面（顔の奥など）が見える
      if(mm&&mm.transparent&&(mm.opacity??1)<=0.6&&o.glass!=='keep'){if(m===b.mesh)droppedGlass++;return;}
      const glow=m===b.mesh?(g0=>g0&&g0.multiplyScalar(CK3D_GLOW_GAIN))(ck3dGlowOf(b,mm)):null;
      if(m===b.mesh&&m.material){opa=m.material.transparent?(m.material.opacity??1):1;if(m.userData&&m.userData.tone&&typeof LINE_TONE_S!=='undefined'&&LINE_TONE_S[m.userData.tone.kind])bakedTone++;}
      ck3dMeshTris(m,glow,soup);});
    if(!soup.length)continue;
    if(glass.length){const ctr=new THREE.Box3().setFromObject(b.mesh).getCenter(new THREE.Vector3());for(const G of glass)if(G.bb.containsPoint(ctr)&&!(b.mesh.material.transparent&&(b.mesh.material.opacity??1)<=0.6)){for(let k=2;k<soup.length;k+=3)soup[k].lerp(G.c,G.a);}}
    if(soup.length)parts.push({name:String(b.name||('body'+b.colorIdx)),soup,tris:soup.length/9,opa});}
  let total=parts.reduce((s,p)=>s+p.tris,0),dropped=0;
  if(total>maxTri){parts.sort((a,b)=>a.tris-b.tris);while(total>maxTri&&parts.length>1){const p=parts.shift();total-=p.tris;dropped++;}} // 曲面の分割を粗くする代わりに小さい体から落とす（判断: DESIGN）
  // 頂点をまとめて（位置・法線・色が同じなら同じ頂点）インデックスにする
  const meshes=[],chunks=[];let off=0;const pushBuf=(arr,target)=>{const pad=(4-(off%4))%4;if(pad){chunks.push(new Uint8Array(pad));off+=pad;}const u=new Uint8Array(arr.buffer,arr.byteOffset,arr.byteLength);chunks.push(u);const bv={buffer:0,byteOffset:off,byteLength:u.byteLength,...(target?{target}:{})};off+=u.byteLength;return bv;};
  const bufferViews=[],accessors=[],gmeshes=[],nodes=[],materials=[];
  for(const p of parts){const map=new Map(),P=[],Nn=[],Cc=[],I=[];const s=p.soup;
    for(let k=0;k<s.length;k+=3){const w=s[k],n=s[k+1],c=s[k+2],R=[ck3dSrgb8(c.r),ck3dSrgb8(c.g),ck3dSrgb8(c.b)];
      const key=Math.round(w.x*1e3)+','+Math.round(w.y*1e3)+','+Math.round(w.z*1e3)+'|'+Math.round(n.x*100)+','+Math.round(n.y*100)+','+Math.round(n.z*100)+'|'+R.join(',');
      let id=map.get(key);if(id===undefined){id=P.length/3;map.set(key,id);P.push(w.x,w.y,w.z);Nn.push(n.x,n.y,n.z);Cc.push(R[0],R[1],R[2],Math.round(255*p.opa));}I.push(id);}
    const nv=P.length/3,pa=new Float32Array(P),na=new Float32Array(Nn),ca=new Uint8Array(Cc),ia=nv<65536?new Uint16Array(I):new Uint32Array(I);
    const mn=[Infinity,Infinity,Infinity],mx=[-Infinity,-Infinity,-Infinity];for(let i=0;i<nv;i++)for(let a=0;a<3;a++){const v=pa[i*3+a];if(v<mn[a])mn[a]=v;if(v>mx[a])mx[a]=v;}
    const acc=(arr,ty,ct,count,extra,target)=>{bufferViews.push(pushBuf(arr,target));accessors.push({bufferView:bufferViews.length-1,componentType:ct,count,type:ty,...extra});return accessors.length-1;};
    const aP=acc(pa,'VEC3',5126,nv,{min:mn,max:mx},34962),aN=acc(na,'VEC3',5126,nv,{},34962),aC=acc(ca,'VEC4',5121,nv,{normalized:true},34962),aI=acc(ia,'SCALAR',nv<65536?5123:5125,I.length,{min:[0],max:[nv-1]},34963);
    materials.push({name:p.name,pbrMetallicRoughness:{baseColorFactor:[1,1,1,1],metallicFactor:0,roughnessFactor:.75},doubleSided:true,...(p.opa<1?{alphaMode:'BLEND'}:{})});
    gmeshes.push({name:p.name,primitives:[{attributes:{POSITION:aP,NORMAL:aN,COLOR_0:aC},indices:aI,material:materials.length-1,mode:4}]});
    nodes.push({name:p.name,mesh:gmeshes.length-1});meshes.push({name:p.name,verts:nv,tris:I.length/3});}
  const json={asset:{version:'2.0',generator:'CadKit export.glb_color (ck3d v1)'},scene:0,scenes:[{name:'ck3d',nodes:nodes.map((n,i)=>i)}],nodes,meshes:gmeshes,materials,accessors,bufferViews,buffers:[{byteLength:off}],
    extras:{unit:'mm',up:'Y',colorSpace:'srgb'}};
  const bin=new Uint8Array(off);{let q=0;for(const c of chunks){bin.set(c,q);q+=c.byteLength;}}
  let js=new TextEncoder().encode(JSON.stringify(json));const jpad=(4-js.length%4)%4;if(jpad){const t=new Uint8Array(js.length+jpad);t.set(js);t.fill(0x20,js.length);js=t;}
  const binPad=(4-bin.length%4)%4,binL=bin.length+binPad,total2=12+8+js.length+8+binL,out=new Uint8Array(total2),dv=new DataView(out.buffer);
  dv.setUint32(0,0x46546C67,true);dv.setUint32(4,2,true);dv.setUint32(8,total2,true);dv.setUint32(12,js.length,true);dv.setUint32(16,0x4E4F534A,true);out.set(js,20);
  dv.setUint32(20+js.length,binL,true);dv.setUint32(24+js.length,0x004E4942,true);out.set(bin,28+js.length);
  let b64='';for(let i=0;i<out.length;i+=0x8000)b64+=String.fromCharCode.apply(null,out.subarray(i,i+0x8000));b64=btoa(b64);
  const bb=new THREE.Box3();for(const b of list)bb.expandByObject(b.mesh);const sz=bb.getSize(new THREE.Vector3());
  return{glb:b64,bytes:out.length,triangles:meshes.reduce((s,m)=>s+m.tris,0),vertices:meshes.reduce((s,m)=>s+m.verts,0),meshes:meshes.length,dropped,droppedGlass,bakedTone,
    cam:o.cam||(()=>{try{const r=ck3dBuild({view:o.view||'iso',bodies:o.bodies,style:'flat',margin:Number.isFinite(+o.margin)?+o.margin:.06,width:o.width||1000});return ck3dSvgCam(r);}catch(_){return ck3dCamInfo(list,o.view||'iso',null);}})(),size_mm:[sz.x,sz.y,sz.z].map(v=>+v.toFixed(2)),ms:Math.round(performance.now()-t0)};
}
// 検査用: 自分の GLB を読み直して three のメッシュにする（頂点色は sRGB の値→線形へ）
function ck3dGlbParse(b64){
  const s=atob(b64),u=new Uint8Array(s.length);for(let i=0;i<s.length;i++)u[i]=s.charCodeAt(i);const dv=new DataView(u.buffer);
  const magic=dv.getUint32(0,true),ver=dv.getUint32(4,true),len=dv.getUint32(8,true),jl=dv.getUint32(12,true),jt=dv.getUint32(16,true);
  const json=JSON.parse(new TextDecoder().decode(u.subarray(20,20+jl))),bl=dv.getUint32(20+jl,true),bt=dv.getUint32(24+jl,true),bin=u.subarray(28+jl,28+jl+bl);
  const info={magic:magic===0x46546C67,ver,lenOk:len===u.length,jsonChunk:jt===0x4E4F534A,binChunk:bt===0x004E4942,meshes:json.meshes.length,accOk:true,idxOk:true,tris:0,colors:{}};
  const read=(ai)=>{const a=json.accessors[ai],v=json.bufferViews[a.bufferView],n={VEC3:3,VEC4:4,SCALAR:1}[a.type],C={5126:Float32Array,5121:Uint8Array,5123:Uint16Array,5125:Uint32Array}[a.componentType];
    return{a,arr:new C(bin.buffer.slice(bin.byteOffset+v.byteOffset,bin.byteOffset+v.byteOffset+a.count*n*C.BYTES_PER_ELEMENT))};};
  const group=new THREE.Group();
  for(const m of json.meshes){const pr=m.primitives[0],P=read(pr.attributes.POSITION),Nn=read(pr.attributes.NORMAL),Cc=read(pr.attributes.COLOR_0),I=read(pr.indices);
    for(let i=0;i<P.a.count;i++)for(let k=0;k<3;k++){const v=P.arr[i*3+k];if(v<P.a.min[k]-1e-3||v>P.a.max[k]+1e-3)info.accOk=false;}
    for(const x of I.arr)if(x>=P.a.count)info.idxOk=false;info.tris+=I.a.count/3;
    for(let i=0;i<Cc.a.count;i++){const k=Cc.arr[i*4]+','+Cc.arr[i*4+1]+','+Cc.arr[i*4+2];info.colors[k]=(info.colors[k]||0)+1;}
    const g=new THREE.BufferGeometry();g.setAttribute('position',new THREE.BufferAttribute(P.arr,3));g.setAttribute('normal',new THREE.BufferAttribute(Nn.arr,3));
    const lc=new Float32Array(Cc.a.count*3);for(let i=0;i<Cc.a.count;i++)for(let k=0;k<3;k++){const c=new THREE.Color().setRGB(Cc.arr[i*4+k]/255,0,0,THREE.SRGBColorSpace);lc[i*3+k]=c.r;}
    g.setAttribute('color',new THREE.BufferAttribute(lc,3));g.setIndex(new THREE.BufferAttribute(I.arr,1));
    group.add(new THREE.Mesh(g,new THREE.MeshStandardMaterial({vertexColors:true,metalness:0,roughness:.75,side:THREE.DoubleSide})));}
  info.json=json;return{group,info};
}
// 検査用: GLB を読み直したメッシュ群を、画面と同じ光・同じ描画で、体の代わりに撮る（体は隠す）
function ck3dShootGroup(group,list,cam,w,h,region){
  const hide=[];for(const b of bodies)if(b.mesh.visible){b.mesh.visible=false;hide.push(b.mesh);}
  scene.add(group);const restoreHelp=shotHideHelpers();group.visible=true;const bg0=scene.background;scene.background=null;
  const r2=shotRenderer||(shotRenderer=new THREE.WebGLRenderer({antialias:true,alpha:true,preserveDrawingBuffer:true,stencil:true}));
  r2.setPixelRatio(1);r2.setSize(w,h,false);r2.outputColorSpace=renderer.outputColorSpace;r2.toneMapping=renderer.toneMapping;r2.toneMappingExposure=renderer.toneMappingExposure;r2.setClearColor(0x000000,0);
  if(region)cam.setViewOffset(region.fw,region.fh,region.x,region.y,region.w,region.h);else cam.clearViewOffset();cam.updateProjectionMatrix();
  try{r2.render(scene,cam);const c=document.createElement('canvas');c.width=w;c.height=h;const ctx=c.getContext('2d',{willReadFrequently:true});ctx.drawImage(r2.domElement,0,0);return{canvas:c,data:ctx.getImageData(0,0,w,h).data};}
  finally{restoreHelp();scene.remove(group);scene.background=bg0;for(const m of hide)m.visible=true;}
}
// 材質の表に絵（textureAssetId）があるのに、画面の材質にまだ絵が付いていない体は、ここで絵を読んでおく（胸のメーターの光など・第13波）
async function ck3dPreloadTextures(list){
  for(const b of list){const m=b.mesh.material,bm=bodyMaterials[b.colorIdx];if(!bm||!bm.textureAssetId||(m&&m.map&&m.map.image&&m.map.image.width>0))continue;
    const data=typeof imageAssetData==='function'?imageAssetData(bm.textureAssetId):null;if(!data)continue;
    try{const img=new Image();img.src=data;await img.decode();const t=new THREE.Texture(img);t.colorSpace=THREE.SRGBColorSpace;b.mesh.userData.__ck3dTex=t;}catch(_){}}
}
reg({id:'export.glb_color',group:'export',readonly:true,summary:'いまの体を、画面と同じ色を頂点色に焼き込んだ GLB（glTF 2.0 バイナリ・mm・Y上）にする。体ごとに1メッシュ。塗り分けシェーダの色は同じ式で頂点ごとに求め、境で三角形を切る。cam は export.svg_color と同じ初期カメラ（スライドショーで回せる3D の元）',
  params:{view:'iso(既定)|front|…（cam の向き）',bodies:'対象の体（既定=表示中の全部）',maxTriangles:'三角形の上限（既定200000。超えたら小さい体から落とす）',glass:'drop(既定: 不透明度0.6以下の半透明の体は入れない)|keep'},example:{view:'front'},
  async run(p){await ck3dPreloadTextures(ck3dBodies((p||{}).bodies));try{return ck3dGlb(p||{});}finally{for(const b of bodies)if(b.mesh.userData)delete b.mesh.userData.__ck3dTex;}}});
reg({id:'export.png_alpha',group:'export',readonly:true,summary:'画面と同じ描画で背景を透明にし、物体にぴったり＋余白で切り抜いた PNG（dataURL）を返す。SVG の図形が多すぎる時の逃げ道',
  params:{view:'iso(既定)',margin:'余白の割合（既定0.06）',bodies:'対象の体',width:'長辺の画素（既定1000）'},example:{view:'iso',width:800},
  run(p){const r=ck3dPng(p);return{png:r.png,w:r.w,h:r.h,view:p.view||'iso'};}});
// 登録名でモデルを作る（第12波）。export.layout と #editslide の model で同じ一覧を使う。
//  tin=鉄の童（初代）・maru-a/b/c=鞠の童（四代目の色 a/b/c）・spider=土蜘蛛（軽い版）・tinrobot=鞠の童 a（第11波の名前。互換）・models/*.json のファイル名
const CK3D_MODELS={tin:{label:'鉄の童',make:()=>makeTinRobot({})},'maru-a':{label:'鞠の童（a）',make:()=>makeTinRobot({style:'v4',palette:'a'})},
  'maru-b':{label:'鞠の童（b ミント）',make:()=>makeTinRobot({style:'v4',palette:'b'})},'maru-c':{label:'鞠の童（c 夜空）',make:()=>makeTinRobot({style:'v4',palette:'c'})},
  spider:{label:'土蜘蛛',make:()=>makeSpiderBot({lite:true})},tinrobot:{label:'鞠の童（a）',make:()=>makeTinRobot({style:'v4',palette:'a'})}};
async function ck3dFetchText(url){
  try{const r=await fetch(url);if(r.ok)return await r.text();}catch(_){}
  return await new Promise((ok,ng)=>{const x=new XMLHttpRequest();x.open('GET',url);x.onload=()=>(x.status===200||x.status===0)&&x.responseText?ok(x.responseText):ng(new Error('読めない: '+url));x.onerror=()=>ng(new Error('読めない: '+url+'（file:// で開いているとブラウザが止めることがある）'));x.send();});
}
async function ck3dMakeModel(name,options){
  name=String(name||'');
  if(!OCCT&&typeof ensureOCCT==='function')await ensureOCCT(); // ロボは OCCT が要る（読み込む前に作ると alert で止まる）
  if(!OCCT)throw new Error('OCCT を読み込めない');
  const R=CK3D_MODELS[name];
  if(R){if(options&&(name==='tin'||name==='tinrobot'||/^maru-/.test(name)))makeTinRobot(Object.assign({style:name==='tin'?undefined:'v4',palette:name==='tin'?undefined:(name.slice(5)||'a')},options));
    else if(options&&name==='spider')makeSpiderBot(Object.assign({lite:true},options));else R.make();
    if(!bodies.length)throw new Error('「'+name+'」を作れない（OCCT が読めない？）');return{model:name,label:R.label};}
  const m=/^(?:models\/)?([\w\-]+?)(?:\.json)?$/.exec(name);
  if(!m)throw new Error('model「'+name+'」は '+Object.keys(CK3D_MODELS).join('|')+' か models/*.json のファイル名');
  const file='models/'+m[1]+'.json';
  loadProject(JSON.parse(await ck3dFetchText(file)));
  if(!bodies.length)throw new Error(file+' に体が無い');return{model:file,label:m[1]};
}
reg({id:'export.layout',group:'export',readonly:true,summary:'複数のモデルを、行・格子に等間隔で並べた1枚の色つきSVGにする。各モデルは縦横比を保って枠に収め、中央に置く。名前は SVG に入れず、各モデルの {x,y,w,h,name}（と名前の置き場所 label）を返す（SlideKit が文字枠で重ねる）。作業中のモデルは終わると元に戻る',
  params:{items:'[{model:"tin"|"maru-a"|"maru-b"|"maru-c"|"spider"|"models/xxx.json"|"現在", options?:{style:"v4",palette:"b"}, project?:(プロジェクトJSON か文字列), name?}]',layout:'row(既定)|grid',cols:'grid の列数（既定=√n の切り上げ）',gap:'モデル間のすき間（箱の短辺に対する割合。既定0.04）',box:'{w,h} 全体の枠（既定 1600×900）',labels:'true で名前の置き場所を空ける',view:'iso',style:'cel',margin:'各モデルの余白割合(既定0.04)',outline:true},example:{items:[{model:'tinrobot',name:'鉄の童'}],layout:'row',box:{w:1600,h:600}},
  async run(p){
    const items=Array.isArray(p.items)?p.items:[];if(!items.length)throw new Error('items が要る');
    const box=Object.assign({w:1600,h:900},p.box||{}),n=items.length,layout=p.layout==='grid'?'grid':'row',cols=layout==='row'?n:Math.max(1,Math.floor(p.cols||Math.ceil(Math.sqrt(n)))),rows=Math.ceil(n/cols);
    const gapK=Number.isFinite(+p.gap)?+p.gap:.04,gap=gapK*Math.min(box.w,box.h),labelH=p.labels?Math.min(box.h/rows*.14,box.h*.08+8):0;
    const cw=(box.w-gap*(cols-1))/cols,ch=(box.h-gap*(rows-1))/rows,saved=projectData(),t0=performance.now(),pieces=[];let genMs=0;
    try{
      for(let i=0;i<n;i++){
        const it=items[i];
        if(it.project){loadProject(typeof it.project==='string'?JSON.parse(it.project):it.project);}
        else if(it.model&&it.model!=='current'&&it.model!=='現在'){const t0=performance.now();await ck3dMakeModel(it.model,it.options);genMs+=performance.now()-t0;}
        const r=ck3dBuild({view:p.view,style:p.style,margin:Number.isFinite(+p.margin)?+p.margin:.04,maxShapes:Math.floor((p.maxShapes||600)/n),width:p.width||700});
        pieces.push({r,name:it.name||''});
        if(r.fallback)throw new Error('「'+(it.name||i)+'」は図形が多すぎる（maxShapes を上げるか export.png_alpha を使う）');
      }
    }finally{const seq0=saved.seq;loadProject(saved);if(typeof seq0==='number')seq=seq0;}
    const placed=[];let svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+box.w+' '+box.h+'" width="'+box.w+'" height="'+box.h+'" data-ck3d="1">\n<metadata id="cadkit3d">'+ck3dEsc(JSON.stringify({v:1,layout,view:p.view||'iso',style:p.style||'cel',shapes:pieces.reduce((s,q)=>s+q.r.shapes,0),items:n,project:null,projectBytes:0}))+'</metadata>\n<g id="ck-fill">\n',lines='';
    pieces.forEach((q,i)=>{
      const c=i%cols,rw=Math.floor(i/cols),cx=c*(cw+gap),cy=rw*(ch+gap),r=q.r,aw=cw,ah=ch-labelH,s=Math.min(aw/r.W,ah/r.H),w=r.W*s,h=r.H*s,x=cx+(aw-w)/2,y=cy+(ah-h)/2;
      placed.push({name:q.name,x:+x.toFixed(1),y:+y.toFixed(1),w:+w.toFixed(1),h:+h.toFixed(1),cell:{x:+cx.toFixed(1),y:+cy.toFixed(1),w:+cw.toFixed(1),h:+ch.toFixed(1)},label:p.labels?{x:+cx.toFixed(1),y:+(cy+ch-labelH).toFixed(1),w:+cw.toFixed(1),h:+labelH.toFixed(1)}:null,shapes:r.shapes,size_mm:r.size_mm});
      for(const L of r.layers)svg+='<path fill="'+L.fill+'" stroke="'+L.fill+'" stroke-width="0.6" stroke-linejoin="round" d="'+ck3dPath(L.loops,x+r.ox*s,y+r.oy*s,s)+'" data-body="'+ck3dEsc(q.name+(q.name?':':'')+L.body)+'"/>\n';
      if(p.outline!==false&&r.outline.length)lines+='<path d="'+ck3dPath(r.outline,x+r.ox*s,y+r.oy*s,s)+'"/>\n';
    });
    svg+='</g>\n<g id="ck-line" fill="none" stroke="#2a2a2a" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round">\n'+lines+'</g>\n</svg>';
    return{svg,w:box.w,h:box.h,layout,cols,rows,items:placed,genMs:Math.round(genMs),exportMs:Math.round(performance.now()-t0-genMs),shapes:pieces.reduce((s,q)=>s+q.r.shapes+1,0),ms:Math.round(performance.now()-t0)};}});
window.__ck3d={shootGroup:ck3dShootGroup,glb:ck3dGlb,glbParse:ck3dGlbParse,camInfo:ck3dCamInfo,models:CK3D_MODELS,make:ck3dMakeModel,build:ck3dBuild,shoot:ck3dShoot,camera:ck3dCamera,frame:ck3dFrame,bodies:ck3dBodies}; // 検査用の入口
// ---- #editslide: SlideKit から開かれた時だけ出る「スライド用の3Dイラスト」の帯（通常の起動では何も起きない）----
(function(){
  if(!/^#editslide/.test(location.hash))return;
  const readReq=()=>{
    let q=null;
    try{const m=/^#editslide=(.+)$/.exec(location.hash);if(m)q=JSON.parse(decodeURIComponent(escape(atob(m[1]))));}catch(_){}
    if(!q)try{q=JSON.parse(localStorage.getItem('ckSlideEdit')||'null');}catch(_){}
    return q;
  };
  const start=async()=>{
    const req=readReq()||{mode:'new'};
    const st={view:req.view||'iso',style:req.style||'cel',margin:Number.isFinite(+req.margin)?+req.margin:.06,outline:req.outline!==false,live:req.live!==false};
    const sendBack=async(res)=>{localStorage.setItem('ckSlideBack',JSON.stringify(res));};
    const render=async()=>{
      const p={view:st.view,style:st.style==='png'?'cel':st.style,margin:st.margin,outline:st.outline};
      const w=Math.max(200,Math.min(2000,Math.round(Math.max(+(req.box&&req.box.w)||0,+(req.box&&req.box.h)||0)*2)||1000));p.width=w;
      const base={deck:req.deck,id:req.id,view:st.view,style:st.style,name:req.name,...(req.model?{model:req.model}:{})};
      if(st.style==='png'){const r=await window.CK_CMD.call('export.png_alpha',{view:st.view,margin:st.margin,width:w});if(!r.ok)throw new Error(r.error);return Object.assign(base,{png:r.result.png,w:r.result.w,h:r.result.h,shapes:0,size_mm:null});}
      const r=await window.CK_CMD.call('export.svg_color',p);if(!r.ok)throw new Error(r.error);const x=r.result;
      if(x.fallback==='png')return Object.assign(base,{png:x.png,w:x.w,h:x.h,shapes:x.shapes,size_mm:x.size_mm,fallback:'png'});
      let project=null;try{const t=JSON.stringify(projectData());if(t.length<=1.5e6)project=t;}catch(_){}
      const res=Object.assign(base,{svg:x.svg,w:x.w,h:x.h,shapes:x.shapes,size_mm:x.size_mm,project});
      if(st.live){ // スライドショーで回せる3D（第13波）: SVG と同じカメラの GLB を付ける。6MB を超えたら付けない
        try{const g=await window.CK_CMD.call('export.glb_color',{view:st.view,cam:x.cam});if(!g.ok)throw new Error(g.error);
          if(g.result.bytes>6e6)res.liveSkipped='size';else{res.glb=g.result.glb;res.cam=g.result.cam;res.glbBytes=g.result.bytes;res.triangles=g.result.triangles;}}
        catch(e){res.liveSkipped='error: '+String(e.message||e).slice(0,160);}}
      return res;
    };
    // 前の project を読み込む / 新規は空から
    try{
      if(req.project)loadProject(typeof req.project==='string'?JSON.parse(req.project):req.project);
      else if(req.model){const busy=document.createElement('div');busy.id='ck3dBusy';busy.style.cssText='position:fixed;top:0;left:0;right:0;z-index:99999;padding:6px 12px;background:#1f2a44;color:#fff;font:13px system-ui,sans-serif';
        busy.textContent='スライド用の3Dイラスト: 「'+((CK3D_MODELS[req.model]||{}).label||req.model)+'」を作っています（ロボは1分ほどかかります）';document.body.appendChild(busy);
        await new Promise(r=>setTimeout(r,50));try{await ck3dMakeModel(req.model);}finally{busy.remove();}}
      else if(req.mode!=='edit'||!bodies.length){if(req.mode==='new')await window.CK_CMD.call('project.new',{kernel:'occt'});}
    }catch(e){if(req.auto){await sendBack({deck:req.deck,id:req.id,...(req.model?{model:req.model}:{}),error:String(e.message||e)});try{window.close();}catch(_){}return;}setStatus('プロジェクトを読めない: '+e.message);}
    if(req.auto){
      try{await sendBack(await render());}catch(e){await sendBack({deck:req.deck,id:req.id,error:String(e.message||e)});}
      try{window.close();}catch(_){}
      return;
    }
    const band=document.createElement('div');band.id='ck3dBand';
    band.style.cssText='position:fixed;top:0;left:0;right:0;z-index:99999;display:flex;align-items:center;gap:10px;padding:5px 12px;background:#1f2a44;color:#fff;font:13px/1.2 system-ui,sans-serif;box-shadow:0 2px 8px #0006';
    const sel=(id,label,opts,val)=>'<label>'+label+' <select id="'+id+'" style="font-size:13px">'+opts.map(o=>'<option value="'+o[0]+'"'+(o[0]===val?' selected':'')+'>'+o[1]+'</option>').join('')+'</select></label>';
    band.innerHTML='<b>スライド用の3Dイラスト</b>'+
      sel('ck3dView','視点',[['iso','斜め上'],['front','正面'],['back','背面'],['left','左'],['right','右'],['top','上'],['bottom','下'],['bird','鳥瞰']],typeof st.view==='string'?st.view:'iso')+
      sel('ck3dStyle','スタイル',[['cel','セル（段）'],['flat','べた塗り'],['shaded','陰影（細かい段）'],['png','透過PNG']],st.style)+
      '<label>余白 <input id="ck3dMargin" type="number" min="0" max="0.4" step="0.01" value="'+st.margin+'" style="width:60px"></label>'+
      '<label><input id="ck3dOutline" type="checkbox"'+(st.outline?' checked':'')+'> 輪郭線</label>'+
      '<label title="スライドショーのとき、絵の上に本物の3Dが出て、ドラッグで回せる"><input id="ck3dLive" type="checkbox"'+(st.live?' checked':'')+'> スライドショーで回せるようにする</label>'+
      '<button id="ck3dUpd" style="font-size:13px">プレビュー更新</button><span id="ck3dInfo" style="opacity:.8"></span><span style="flex:1"></span>'+
      '<button id="ck3dBack" style="font-size:13px;font-weight:bold;background:#ffd24a;border:0;padding:5px 12px;border-radius:4px">スライドへ戻す</button>';
    document.body.appendChild(band);
    const pv=document.createElement('div');pv.id='ck3dPreview';
    pv.style.cssText='position:fixed;right:12px;bottom:34px;z-index:99998;width:300px;background:#fff linear-gradient(45deg,#ddd 25%,transparent 25%,transparent 75%,#ddd 75%),linear-gradient(45deg,#ddd 25%,transparent 25%,transparent 75%,#ddd 75%);background-size:16px 16px;background-position:0 0,8px 8px;border:2px solid #1f2a44;border-radius:6px;padding:6px;box-shadow:0 2px 10px #0006';
    pv.innerHTML='<img id="ck3dImg" style="width:100%;display:block"><div style="font:11px system-ui;background:#fffc;margin-top:4px">プレビュー</div>';
    document.body.appendChild(pv);
    const $$=id=>document.getElementById(id);let last=null;
    const upd=async()=>{
      st.view=$$('ck3dView').value;st.style=$$('ck3dStyle').value;st.margin=Math.max(0,Math.min(.4,+$$('ck3dMargin').value||0));st.outline=$$('ck3dOutline').checked;st.live=$$('ck3dLive').checked;
      $$('ck3dInfo').textContent='描いています…';
      try{last=await render();const img=$$('ck3dImg');img.src=last.svg?('data:image/svg+xml;charset=utf-8,'+encodeURIComponent(last.svg)):last.png;
        $$('ck3dInfo').textContent=(last.svg?'図形 '+last.shapes+' 個':last.fallback?'図形が多いので透過PNG':'透過PNG')+'・'+Math.round(last.w)+'×'+Math.round(last.h)+(last.glb?'・回せる3D '+Math.round(last.glbBytes/1e3)+'KB':last.liveSkipped?'・回せる3Dなし（'+(last.liveSkipped==='size'?'6MBを超える':last.liveSkipped)+'）':'');}
      catch(e){$$('ck3dInfo').textContent='描けない: '+(e.message||e);last=null;}
    };
    for(const id of['ck3dView','ck3dStyle','ck3dMargin','ck3dOutline','ck3dLive'])$$(id).onchange=upd;
    $$('ck3dUpd').onclick=upd;
    $$('ck3dBack').onclick=async()=>{await upd();if(!last)return;await sendBack(last);$$('ck3dInfo').textContent='スライドへ戻しました（このタブは閉じてよい）';try{window.close();}catch(_){}};
    await upd();
  };
  const t=setInterval(()=>{if(window.__bodyCount&&window.CK_CMD&&window.__ck3d){clearInterval(t);start();}},200);
})();
window.__ckCmd=async(id,params)=>JSON.stringify(await CK_CMD.call(id,params));
window.__ckBatch=async(cmds,opts)=>JSON.stringify(await CK_CMD.batch(cmds,opts));
window.__ckList=(f)=>JSON.stringify(CK_CMD.list(f));
window.__ckDescribe=(id)=>JSON.stringify(CK_CMD.describe(id));
})();
