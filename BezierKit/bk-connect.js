// BezierKit つなぐ線（コネクタ）と、あとで直せる効果線。2026-12-19 から作る
// 既存の関数は var __x=x; x=function(){...} で包むだけ。index.html の中身は書き換えない。
(function(){
'use strict';
const SIDES=['t','r','b','l'];
const NORM={t:[0,-1],b:[0,1],l:[-1,0],r:[1,0]};
const dist=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);

// ---------- 図形の外形 ----------
function outlinePoly(p){
  const part=(typeof partsOf==='function'?partsOf(p):[p])[0];
  if(!part||!part.nodes||part.nodes.length<2||!p.closed||p.type==='image'||p.type==='text')return null;
  const ns=part.nodes,pts=[],N=ns.length,m=p.closed?N:N-1;
  for(let i=0;i<m;i++){const a=ns[i],b=ns[(i+1)%N];
    const curved=(a.outX!==a.x||a.outY!==a.y||b.inX!==b.x||b.inY!==b.y);
    pts.push([a.x,a.y]);
    if(curved){for(let k=1;k<12;k++){const t=k/12,u=1-t;
      pts.push([u*u*u*a.x+3*u*u*t*a.outX+3*u*t*t*b.inX+t*t*t*b.x,u*u*u*a.y+3*u*u*t*a.outY+3*u*t*t*b.inY+t*t*t*b.y]);}}}
  return pts;}
function infoOf(id){
  const p=pathById(id);if(!p)return null;
  const b=bboxOfPath(p),cx=(b.l+b.r)/2,cy=(b.t+b.b)/2;
  const poly=outlinePoly(p)||[[b.l,b.t],[b.r,b.t],[b.r,b.b],[b.l,b.b]];
  return{b,cx,cy,poly};}
// 中心から向き u（単位ベクトル）へ出たとき、外形をいちばん遠くで横切る距離
function exitDist(info,u){
  let best=0;const P=info.poly,n=P.length,ox=info.cx,oy=info.cy;
  for(let i=0;i<n;i++){const a=P[i],b=P[(i+1)%n],ex=b[0]-a[0],ey=b[1]-a[1];
    const den=u[0]*ey-u[1]*ex;if(Math.abs(den)<1e-9)continue;
    const t=((a[0]-ox)*ey-(a[1]-oy)*ex)/den,s=((a[0]-ox)*u[1]-(a[1]-oy)*u[0])/den;
    if(t>0&&s>=-1e-9&&s<=1+1e-9&&t>best)best=t;}
  return best;}
function sidePt(info,s){const b=info.b;return s==='t'?[info.cx,b.t]:s==='b'?[info.cx,b.b]:s==='l'?[b.l,info.cy]:[b.r,info.cy];}
function autoSides(A,B){const dx=B.cx-A.cx,dy=B.cy-A.cy;
  if(Math.abs(dx)>=Math.abs(dy))return dx>=0?['r','l']:['l','r'];return dy>=0?['b','t']:['t','b'];}

// ---------- つなぐ線の形を作る ----------
function cleanPts(pts){
  const o=[];pts.forEach(q=>{const l=o[o.length-1];if(!l||dist(l,q)>1e-6)o.push(q);});
  for(let i=o.length-2;i>0;i--){const a=o[i-1],b=o[i],c=o[i+1];
    if((Math.abs(a[0]-b[0])<1e-6&&Math.abs(b[0]-c[0])<1e-6)||(Math.abs(a[1]-b[1])<1e-6&&Math.abs(b[1]-c[1])<1e-6))o.splice(i,1);}
  return o;}
function connNodes(conn){
  const A=infoOf(conn.from),B=infoOf(conn.to);if(!A||!B)return null;
  const gap=Math.max(0,+conn.gap||0),kind=conn.kind||'straight';
  if(kind==='straight'&&!conn.fromSide&&!conn.toSide){
    let dx=B.cx-A.cx,dy=B.cy-A.cy;const L=Math.hypot(dx,dy)||1;dx/=L;dy/=L;
    const ta=exitDist(A,[dx,dy]),tb=exitDist(B,[-dx,-dy]);
    const s=[A.cx+dx*(ta+gap),A.cy+dy*(ta+gap)],e=[B.cx-dx*(tb+gap),B.cy-dy*(tb+gap)];
    return{nodes:[node(s[0],s[1]),node(e[0],e[1])]};}
  const au=autoSides(A,B),fs=SIDES.includes(conn.fromSide)?conn.fromSide:au[0],ts=SIDES.includes(conn.toSide)?conn.toSide:au[1];
  const ns=NORM[fs],ne=NORM[ts],s0=sidePt(A,fs),e0=sidePt(B,ts);
  const s=[s0[0]+ns[0]*gap,s0[1]+ns[1]*gap],e=[e0[0]+ne[0]*gap,e0[1]+ne[1]*gap];
  if(kind==='curve'){
    // ハンドルは出る向きの離れ具合に合わせる（近い時は短く、遠い時は長く）＝S字が間延びせず、ゆるやかにつながる
    const D=dist(s,e),pa=Math.abs((e[0]-s[0])*ns[0]+(e[1]-s[1])*ns[1]),pb=Math.abs((s[0]-e[0])*ne[0]+(s[1]-e[1])*ne[1]);
    const ha=Math.max(24,Math.min(D*.75,pa*.5+D*.2)),hb=Math.max(24,Math.min(D*.75,pb*.5+D*.2)),h=0,a=node(s[0],s[1]),b=node(e[0],e[1]);
    a.outX=s[0]+ns[0]*ha;a.outY=s[1]+ns[1]*ha;b.inX=e[0]+ne[0]*hb;b.inY=e[1]+ne[1]*hb;return{nodes:[a,b],sides:[fs,ts]};}
  let pts;
  const hs=ns[0]!==0,he=ne[0]!==0;
  if(kind==='straight')pts=[s,e];
  else if(hs&&he){
    if(ns[0]===-ne[0]){const mx=(s[0]+e[0])/2;pts=[s,[mx,s[1]],[mx,e[1]],e];}
    else{const ex=ns[0]>0?Math.max(s[0],e[0])+24:Math.min(s[0],e[0])-24;pts=[s,[ex,s[1]],[ex,e[1]],e];}}
  else if(!hs&&!he){
    if(ns[1]===-ne[1]){const my=(s[1]+e[1])/2;pts=[s,[s[0],my],[e[0],my],e];}
    else{const ey=ns[1]>0?Math.max(s[1],e[1])+24:Math.min(s[1],e[1])-24;pts=[s,[s[0],ey],[e[0],ey],e];}}
  else if(hs)pts=[s,[e[0],s[1]],e];
  else pts=[s,[s[0],e[1]],e];
  pts=cleanPts(pts);
  if(kind==='round')return{nodes:roundCorners(pts,conn.radius!=null?+conn.radius:18),sides:[fs,ts]};
  return{nodes:pts.map(q=>node(q[0],q[1])),sides:[fs,ts]};}
// 角の丸いカギ線: 折れる所を半径 r の円弧（4分の1円をベジェで）にする。区間が短い所は半径を縮める
function roundCorners(pts,r){const k=.5522847498,out=[node(pts[0][0],pts[0][1])];
 for(let i=1;i<pts.length-1;i++){const P=pts[i],A=pts[i-1],B=pts[i+1],la=dist(A,P),lb=dist(P,B);
  const rr=Math.max(0,Math.min(r,la/2,lb/2));if(rr<.5){out.push(node(P[0],P[1]));continue;}
  const ua=[(A[0]-P[0])/la,(A[1]-P[1])/la],ub=[(B[0]-P[0])/lb,(B[1]-P[1])/lb];
  const p1=[P[0]+ua[0]*rr,P[1]+ua[1]*rr],p2=[P[0]+ub[0]*rr,P[1]+ub[1]*rr];
  const n1=node(p1[0],p1[1]);n1.outX=p1[0]-ua[0]*rr*k;n1.outY=p1[1]-ua[1]*rr*k;
  const n2=node(p2[0],p2[1]);n2.inX=p2[0]-ub[0]*rr*k;n2.inY=p2[1]-ub[1]*rr*k;out.push(n1,n2);}
 const L=pts[pts.length-1];out.push(node(L[0],L[1]));return out;}

// 描く前に、つないだ図形の今の形から点を作り直す（図形が消えていたら普通の線に戻す）
function syncConnectors(){
  for(const p of state.paths){
    if(!p.conn)continue;
    if(!pathById(p.conn.from)||!pathById(p.conn.to)||p.conn.from===p.conn.to){delete p.conn;continue;}
    const r=connNodes(p.conn);if(!r){delete p.conn;continue;}
    p.nodes=r.nodes;p.closed=false;if(p.subpaths)delete p.subpaths;}}
var __renderConn=render;
render=function(){try{syncConnectors();}catch(e){console.error('bk-connect',e);}try{fxlSyncPanelOnce();}catch(e){}
  const r=__renderConn.apply(this,arguments);try{drawFxHandles();}catch(e){console.error('bk-connect fx',e);}return r;};

// ---------- つなぐ ----------
function panelVals(){return{kind:$('bkcKind').value,gap:Math.max(0,+$('bkcGap').value||0)};}
function connectShapes(fromId,toId,o){
  o=o||{};if(fromId===toId||!pathById(fromId)||!pathById(toId))return null;
  const pv=panelVals(),conn={from:fromId,to:toId,kind:o.kind||pv.kind,gap:o.gap!==undefined?+o.gap:pv.gap};
  if(o.fromSide)conn.fromSide=o.fromSide;if(o.toSide)conn.toSide=o.toSide;
  const r=connNodes(conn);if(!r)return null;
  const st=currentDrawStyle(false);if(st.stroke==='none'){st.stroke='#222222';}
  if(!st.arrow)st.arrow=o.arrow||'end';else if(o.arrow)st.arrow=o.arrow;
  if(o.arrow==='none')delete st.arrow;
  pushUndo();
  const p=Object.assign({id:nextId++,nodes:r.nodes,closed:false,layerId:state.activeLayer,fill:'none',conn},st);
  if(state.animation)p.frameIndex=state.animation.currentFrame;
  state.paths.push(p);setSelection([p.id]);setStatus('つなぐ線を作った。図形を動かすと矢印の端が付いてくる');return p;}
function connectSelected(){
  const ids=state.selectedPaths.filter(id=>{const p=pathById(id);return p&&!p.conn;});
  if(ids.length!==2){setStatus('つなぎたい図形を2つ選んでから押して（1つ目→2つ目の向きに矢印が付く）');return;}
  connectShapes(ids[0],ids[1]);}
function selectedConn(){const p=pathById(state.selectedPath);return p&&p.conn?p:null;}
function editConn(fn){const p=selectedConn();if(!p)return;pushUndo();fn(p.conn);render();}

// ---------- 道具「つなぐ線」----------
let cdrag=null;
function hitId(e){
  const els=document.elementsFromPoint(e.clientX,e.clientY);
  for(const x of els){const g=x.closest&&x.closest('#art [data-id]');if(g){const id=+g.dataset.id,p=pathById(id);if(p&&!p.conn&&!p.locked)return id;}}
  return null;}
function showPreview(e){
  render();const A=infoOf(cdrag.from);if(!A)return;const q=point(e);
  overlay.appendChild(el('path',{d:'M'+A.b.l+' '+A.b.t+'H'+A.b.r+'V'+A.b.b+'H'+A.b.l+'Z',fill:'none',stroke:'#1473e6','stroke-width':2,'vector-effect':'non-scaling-stroke','pointer-events':'none'}));
  overlay.appendChild(el('path',{d:'M'+A.cx+' '+A.cy+'L'+q.x+' '+q.y,fill:'none',stroke:'#1473e6','stroke-width':2,'stroke-dasharray':'6 4','vector-effect':'non-scaling-stroke','pointer-events':'none'}));
  const h=hitId(e);if(h&&h!==cdrag.from){const B=infoOf(h);overlay.appendChild(el('path',{d:'M'+B.b.l+' '+B.b.t+'H'+B.b.r+'V'+B.b.b+'H'+B.b.l+'Z',fill:'none',stroke:'#1473e6','stroke-width':3,'vector-effect':'non-scaling-stroke','pointer-events':'none'}));}}
svg.addEventListener('pointerdown',e=>{
  if(state.tool!=='connect'||e.button!==0)return;
  e.stopImmediatePropagation();e.preventDefault();
  const id=hitId(e);if(id===null){setStatus('つなぐ線: 1つ目の図形の上から押して、2つ目の図形までドラッグ');return;}
  cdrag={from:id};showPreview(e);},true);
window.addEventListener('pointermove',e=>{if(!cdrag)return;showPreview(e);},true);
window.addEventListener('pointerup',e=>{
  if(!cdrag)return;const from=cdrag.from;cdrag=null;
  const to=hitId(e);if(to!==null&&to!==from)connectShapes(from,to);else{render();setStatus('2つ目の図形の上で離して');}},true);
// ツール列に足す
(function(){
  const line=document.querySelector('#toolbar [data-tool="line"]');if(!line)return;
  const b=document.createElement('button');b.dataset.tool='connect';b.setAttribute('aria-label','つなぐ線');
  b.dataset.tip='つなぐ線 (C)・図形から図形へドラッグ。動かすと矢印が付いてくる';
  b.innerHTML='<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2" y="3" width="6" height="6" rx="1"/><rect x="12" y="11" width="6" height="6" rx="1"/><path d="M8 6h4v5"/><path d="M10.5 9.5 12 11l1.5-1.5"/></svg>';
  line.after(b);b.addEventListener('click',()=>setTool('connect'));
  const tip=document.getElementById('tbTip');let timer=null;
  b.addEventListener('pointerenter',()=>{timer=setTimeout(()=>{if(!tip)return;const r=b.getBoundingClientRect();tip.replaceChildren();
    const n=document.createElement('b');n.textContent='つなぐ線';tip.appendChild(n);const k=document.createElement('kbd');k.textContent='C';tip.appendChild(k);
    const d=document.createElement('span');d.className='d';d.textContent='図形から図形へドラッグ。動かすと矢印が付いてくる';tip.appendChild(d);
    tip.style.display='flex';tip.style.left=(r.right+8)+'px';tip.style.top=Math.round(r.top+r.height/2-tip.offsetHeight/2)+'px';},250);});
  b.addEventListener('pointerleave',()=>{clearTimeout(timer);if(tip)tip.style.display='none';});
})();
var __setToolConn=setTool;
setTool=function(tool){const r=__setToolConn.apply(this,arguments);
  if(tool==='connect'){$('hint').textContent='1つ目の図形から2つ目の図形までドラッグ。線の種類・すき間は右パネルの「つなぐ線」、矢印の形は「線」の欄';}
  return r;};
document.addEventListener('keydown',e=>{
  if(e.metaKey||e.ctrlKey||e.altKey||e.key.toLowerCase()!=='c')return;
  const t=e.target;if(t&&(t.tagName==='INPUT'||t.tagName==='TEXTAREA'||t.tagName==='SELECT'||t.isContentEditable))return;
  e.preventDefault();setTool('connect');},true);

// ---------- 右パネル ----------
(function(){
  const fx=document.getElementById('fxlMake');const sec=fx&&fx.closest('section');if(!sec)return;
  const s=document.createElement('section');
  s.innerHTML='<h2>つなぐ線</h2>'
   +'<div class="row g3"><label title="直線・直角に折れるカギ線・曲線">形 <select id="bkcKind"><option value="straight">直線</option><option value="elbow">カギ線</option><option value="round">角の丸いカギ線</option><option value="curve">曲線</option></select></label>'
   +'<label title="図形の外形から線の端を何pxはなすか">すき間 <input id="bkcGap" type="number" value="6" min="0" max="200" step="1"></label></div>'
   +'<div class="row g2"><button id="bkcMake" title="図形を2つ選ぶと、1つ目から2つ目へ矢印でつなぐ">矢印でつなぐ</button><button id="bkcCut" title="選んだつなぐ線を、図形に付かない普通の線にする">つながりを外す</button></div>'
   +'<div class="row"><span class="hint">つなぐ線を選ぶと、形とすき間を変えられる。矢印の向き・色・太さ・破線は「線」の欄</span></div>';
  sec.after(s);
  $('bkcMake').addEventListener('click',connectSelected);
  $('bkcCut').addEventListener('click',()=>{const p=selectedConn();if(!p){setStatus('つなぐ線を選んでから押して');return;}pushUndo();delete p.conn;render();setStatus('つながりを外した（普通の線）');});
  $('bkcKind').addEventListener('change',()=>editConn(c=>{c.kind=$('bkcKind').value;}));
  $('bkcGap').addEventListener('change',()=>editConn(c=>{c.gap=Math.max(0,+$('bkcGap').value||0);}));
})();
var __renderPanelConn=render;
let lastConnSel=null;
render=function(){const r=__renderPanelConn.apply(this,arguments);
  const p=selectedConn();if(p&&p!==lastConnSel&&$('bkcKind')){$('bkcKind').value=p.conn.kind||'straight';$('bkcGap').value=p.conn.gap||0;}lastConnSel=p;return r;};

// ---------- 複製したとき、両方の図形も一緒に複製したならつながりを新しい図形へ付け替える ----------
function remapCopies(srcIds,dstIds){
  const m=new Map();srcIds.forEach((id,i)=>{if(dstIds[i]!==undefined)m.set(id,dstIds[i]);});
  dstIds.forEach(id=>{const p=pathById(id);if(p&&p.conn&&m.has(p.conn.from)&&m.has(p.conn.to)){p.conn.from=m.get(p.conn.from);p.conn.to=m.get(p.conn.to);}});}
var __dupConn=duplicateSelection;
duplicateSelection=function(){const before=state.selectedPaths.slice();const r=__dupConn.apply(this,arguments);
  if(state.selectedPaths.length===before.length){remapCopies(before,state.selectedPaths.slice());render();}return r;};
var __pasteConn=pasteClipboard;
pasteClipboard=function(){const ids=(typeof clipboard!=='undefined'?clipboard:[]).map(p=>p.id);const r=__pasteConn.apply(this,arguments);
  if(ids.length&&state.selectedPaths.length===ids.length){remapCopies(ids,state.selectedPaths.slice());render();}return r;};

// ====================== あとで直せる効果線 ======================
const FXL_IDS={kind:'fxlKind',n:'fxlN',w:'fxlW',in:'fxlIn',out:'fxlOut',vr:'fxlVar',ang:'fxlAng',seed:'fxlSeed'};
var __buildFx=buildEffectLines;
buildEffectLines=function(o){const items=__buildFx.apply(this,arguments);
  if(items.length&&items[0].nodes.length>1){const n=items[0].nodes;items[0].fxl=Object.assign({},o,{ref:[n[0].x,n[0].y,n[1].x,n[1].y]});}
  return items;};
function fxlOwner(){
  for(const id of state.selectedPaths){const p=pathById(id);if(!p)continue;if(p.fxl)return p;
    if(p.groupId){const q=state.paths.find(x=>x.groupId===p.groupId&&x.fxl);if(q)return q;}}
  return null;}
// 動かした・大きさを変えた・回した後の値（最初の三角形の2点から、移動・回転・拡大を割り出す）
function fxlNow(owner){
  const f=owner.fxl,n=owner.nodes,r=f.ref,o=Object.assign({},f);delete o.ref;
  if(!r||n.length<2)return o;
  const ax=r[2]-r[0],ay=r[3]-r[1],bx=n[1].x-n[0].x,by=n[1].y-n[0].y,la=Math.hypot(ax,ay),lb=Math.hypot(bx,by);
  if(la<1e-9||lb<1e-9)return o;
  const s=lb/la,rot=Math.atan2(by,bx)-Math.atan2(ay,ax),c=Math.cos(rot),si=Math.sin(rot);
  if(Math.abs(s-1)<1e-6&&Math.abs(rot)<1e-6){o.cx=f.cx+n[0].x-r[0];o.cy=f.cy+n[0].y-r[1];return o;}
  const dx=f.cx-r[0],dy=f.cy-r[1];
  o.cx=n[0].x+s*(c*dx-si*dy);o.cy=n[0].y+s*(si*dx+c*dy);
  o.in=f.in*s;o.out=f.out*s;if(f.kind==='flow'){o.w=f.w*s;o.ang=f.ang+rot*180/Math.PI;}
  return o;}
function fxlMembers(owner){return owner.groupId?state.paths.filter(p=>p.groupId===owner.groupId):[owner];}
// o で描き直す（同じ場所・同じ重なり順・同じ見た目で、三角形を作り直す）
function fxlRebuild(owner,o){
  const mem=fxlMembers(owner),idx=state.paths.indexOf(mem[0]),gid=owner.groupId;
  const style={fill:owner.fill,stroke:owner.stroke,width:owner.width,opacity:owner.opacity,layerId:owner.layerId,frameIndex:owner.frameIndex};
  const items=__buildFx(Object.assign({},o));
  items.forEach(p=>{p.groupId=gid;Object.keys(style).forEach(k=>{if(style[k]!==undefined)p[k]=style[k];});});
  items[0].fxl=Object.assign({},o,{ref:[items[0].nodes[0].x,items[0].nodes[0].y,items[0].nodes[1].x,items[0].nodes[1].y]});
  const set=new Set(mem);state.paths=state.paths.filter(p=>!set.has(p));
  state.paths.splice(Math.min(idx,state.paths.length),0,...items);
  state.selectedPaths=items.map(p=>p.id);state.selectedPath=items[items.length-1].id;state.selectedPart=0;state.selectedNode=null;
  return items;}
function fxlPanelVals(base){
  const g=id=>$(id).value,o=Object.assign({},base),num=(id,d)=>{const v=+g(id);return g(id)!==''&&Number.isFinite(v)?v:d;};
  o.kind=g('fxlKind');o.n=Math.max(4,Math.min(400,Math.round(num('fxlN',o.n))));o.w=Math.max(.2,num('fxlW',o.w));
  o.in=Math.max(0,num('fxlIn',o.in));o.out=Math.max(20,num('fxlOut',o.out));o.vr=Math.max(0,Math.min(.9,num('fxlVar',o.vr*100)/100));
  o.ang=num('fxlAng',o.ang);o.seed=Math.max(1,Math.round(num('fxlSeed',o.seed)));return o;}
function fxlToPanel(o){
  $('fxlKind').value=o.kind;$('fxlN').value=o.n;$('fxlW').value=Math.round(o.w*100)/100;$('fxlIn').value=Math.round(o.in);$('fxlOut').value=Math.round(o.out);
  $('fxlVar').value=Math.round(o.vr*100);$('fxlAng').value=Math.round(o.ang*10)/10;$('fxlSeed').value=o.seed;}
let fxlSynced=null;
function fxlSyncPanelOnce(){ // 選び直したときだけ、右パネルの欄をその効果線の値に合わせる
  if(fxlDrag)return;const ow=fxlOwner();const key=ow?ow.id:null;
  if(key!==fxlSynced){fxlSynced=key;if(ow&&$('fxlKind'))fxlToPanel(fxlNow(ow));}}
Object.values(FXL_IDS).forEach(id=>$(id).addEventListener('change',()=>{
  const ow=fxlOwner();if(!ow||fxlDrag)return;
  const o=fxlPanelVals(fxlNow(ow));if(o.kind==='focus'&&o.in>=o.out){setStatus('「抜き」は「長さ」より小さくして');return;}
  pushUndo();const items=fxlRebuild(ow,o);fxlSynced=items[0].id;render();setStatus('効果線を描き直した');}));
// 中心・抜き・向きのつまみ
let fxlDrag=null;
function drawFxHandles(){
  const ow=fxlOwner();if(!ow||state.tool==='connect')return;
  const o=fxlNow(ow);
  const mk=(cx,cy,r,fill,kind,tip)=>{const c=el('circle',{cx,cy,r:7,fill,stroke:'#1473e6','stroke-width':2,'vector-effect':'non-scaling-stroke',class:'fxl-handle','data-fxl':kind,style:'cursor:grab;pointer-events:all'});
    const t=document.createElementNS('http://www.w3.org/2000/svg','title');t.textContent=tip;c.appendChild(t);overlay.appendChild(c);return c;};
  if(o.kind==='focus'&&o.in>0){overlay.appendChild(el('circle',{cx:o.cx,cy:o.cy,r:o.in,fill:'none',stroke:'#1473e6','stroke-width':1,'stroke-dasharray':'4 4','vector-effect':'non-scaling-stroke','pointer-events':'none'}));
    const a=-Math.PI/4;mk(o.cx+o.in*Math.cos(a),o.cy+o.in*Math.sin(a),7,'#ffffff','in','ドラッグで抜き（中心の空白）の大きさを変える');}
  if(o.kind==='flow'){const a=o.ang*Math.PI/180,d=o.out/2+30;
    overlay.appendChild(el('path',{d:'M'+o.cx+' '+o.cy+'L'+(o.cx+d*Math.cos(a))+' '+(o.cy+d*Math.sin(a)),fill:'none',stroke:'#1473e6','stroke-width':1,'stroke-dasharray':'4 4','vector-effect':'non-scaling-stroke','pointer-events':'none'}));
    mk(o.cx+d*Math.cos(a),o.cy+d*Math.sin(a),7,'#ffffff','ang','ドラッグで流れる向きを変える');}
  mk(o.cx,o.cy,7,'#ffffff','center','ドラッグで中心を動かす');}
svg.addEventListener('pointerdown',e=>{
  const t=e.target;if(!t||!t.dataset||!t.dataset.fxl||e.button!==0)return;
  const ow=fxlOwner();if(!ow)return;
  e.stopImmediatePropagation();e.preventDefault();
  fxlDrag={kind:t.dataset.fxl,o0:fxlNow(ow),id:ow.id,pushed:false,x0:point(e)};},true);
window.addEventListener('pointermove',e=>{
  if(!fxlDrag)return;const q=point(e),d=fxlDrag,ow=fxlOwner()||pathById(d.id);if(!ow||!ow.fxl)return;
  if(!d.pushed){if(Math.hypot(q.x-d.x0.x,q.y-d.x0.y)<2)return;pushUndo();d.pushed=true;}
  const o=Object.assign({},d.o0);
  if(d.kind==='center'){o.cx=d.o0.cx+q.x-d.x0.x;o.cy=d.o0.cy+q.y-d.x0.y;}
  else if(d.kind==='in'){o.in=Math.max(0,Math.min(o.out*.9,Math.hypot(q.x-o.cx,q.y-o.cy)));}
  else if(d.kind==='ang'){o.ang=Math.round(Math.atan2(q.y-o.cy,q.x-o.cx)*1800/Math.PI)/10;}
  const items=fxlRebuild(ow,o);d.id=items[0].id;fxlSynced=items[0].id;render();fxlToPanel(o);},true);
window.addEventListener('pointerup',()=>{if(fxlDrag){const d=fxlDrag;fxlDrag=null;if(d.pushed)setStatus('効果線を描き直した');}},true);

// 検査・AI 用の入口（BK_CMD の登録口が外に出ていないので、window に置く）
window.BK_CONNECT={connect:(from,to,o)=>{const p=connectShapes(from,to,o);return p?p.id:null;},sync:syncConnectors,
  fxlEdit:(target,o)=>{const p=pathById(target);let ow=p&&p.fxl?p:(p&&p.groupId?state.paths.find(x=>x.groupId===p.groupId&&x.fxl):null);if(!ow)return null;
    pushUndo();const items=fxlRebuild(ow,Object.assign(fxlNow(ow),o||{}));render();return items[0].id;},
  fxlNow:id=>{const p=pathById(id);return p&&p.fxl?fxlNow(p):null;}};
})();
// ---- AI から（BK_CMD）: 2026-12-19 親が追記。登録の口は window.__bkReg ----
(function(){if(!window.__bkReg||!window.BK_CONNECT)return;
 const one=v=>typeof v==='string'&&v[0]==='$'?(state.paths.find(p=>p.name===v.slice(1))||{}).id:+v;
 window.__bkReg({id:'connect',group:'combine',summary:'2つの図形を、図形に付いてくる線（矢印）でつなぐ。図形を動かすと線の端が付いてくる',
  params:{from:{type:'ref',required:true},to:{type:'ref',required:true},kind:{type:'string',default:'straight',desc:'straight|elbow|round（角の丸いカギ線）|curve'},radius:{type:'number',default:18,desc:'round の角の半径 px'},gap:{type:'number',default:6,desc:'図形からはなす px'},arrow:{type:'string',default:'end',desc:'none|end|start|both'},name:{type:'string'}},
  example:{from:'$入荷',to:'$保管',kind:'elbow'},returns:'{ref}',
  run(p){const a=one(p.from),b=one(p.to);if(!pathById(a)||!pathById(b))throw new Error('つなぐ図形が無い');const id=BK_CONNECT.connect(a,b,{kind:p.kind||'straight',gap:p.gap!=null?+p.gap:6,arrow:p.arrow||'end'});if(id&&p.radius!=null&&pathById(id).conn)pathById(id).conn.radius=+p.radius;
   if(!id)throw new Error('つなげなかった');if(p.name)pathById(id).name=String(p.name);render();return{ref:id};}});
 window.__bkReg({id:'fxlines.edit',group:'style',summary:'作った効果線（集中線・流線）を直す。中心・抜き・本数などを変えると描き直す',
  params:{target:{type:'ref',desc:'効果線のグループの図形（省略=選択中）'},cx:{type:'number'},cy:{type:'number'},in:{type:'number',desc:'中心の空白の半径'},out:{type:'number',desc:'外側の半径'},n:{type:'number',desc:'本数'},w:{type:'number',desc:'太さ'},ang:{type:'number',desc:'流線の向き（度）'}},
  example:{target:'$集中線',cx:400,cy:300},returns:'{ok}',
  run(p){const id=p.target!=null?one(p.target):state.selectedPath;if(!pathById(id))throw new Error('効果線が無い');const ch={};['cx','cy','in','out','n','w','ang'].forEach(k=>{if(p[k]!=null)ch[k]=+p[k];});
   const r=BK_CONNECT.fxlEdit(id,ch);if(r===false||r===null)throw new Error('効果線を直せなかった（効果線のグループを指して）');render();return{ok:true};}});
})();
