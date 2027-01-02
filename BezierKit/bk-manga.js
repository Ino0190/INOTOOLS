// ==== 漫画の道具（原稿用紙・コマ割り・フキダシ）====
// index.html の既存の関数（newPath・pushUndo・render・makeClipMask・textCmds・paper のパス演算）を呼ぶだけ。既存の関数の中身は変えない。
// 原稿の枠（裁ち落とし・仕上がり・基本枠）は overlay に描くので、SVG・PNG・PPTX・PDF の書き出しには出ない（ガイドと同じ扱い）。
(function(){
'use strict';
if(typeof state==='undefined'||typeof render!=='function')return;
const MM=72/25.4;            // 1pt=1px、1mm=2.8346px
const mm=v=>v*MM;
const NS='http://www.w3.org/2000/svg';
const $$=id=>document.getElementById(id);
const num=(v,d)=>(v===undefined||v===null||v===''||!isFinite(+v))?d:+v;
const GAP_H=5,GAP_V=2.5;      // コマ間隔の既定（mm）横・縦
const PANEL_MM=0.8;           // コマの線の太さ（mm）

// ---- 原稿用紙の種類（mm。web だけ px）----
// paper=用紙全体（アートボード）、trim=仕上がり枠、inner=基本枠（内側の安全な範囲）。trim の外側3mmが裁ち落とし。
const PAGES={
  A4:{label:'A4（印刷・コピー本）',paper:[216,303],trim:[210,297],inner:[180,270]},
  B5:{label:'B5（同人誌）',paper:[188,263],trim:[182,257],inner:[150,220]},
  B4:{label:'B4（投稿）',paper:[257,364],trim:[220,310],inner:[180,270]},
  '4koma':{label:'四コマ（B5・縦に4つ）',paper:[188,263],trim:[182,257],inner:[150,220],koma:4},
  web:{label:'ウェブ（縦スクロール 幅690px）',px:true,paper:[690,2400],trim:[690,2400],inner:[630,2340],noBleed:true}
};
function pageGeom(key){
  const d=PAGES[key];if(!d)throw new Error('原稿の種類「'+key+'」が無い（A4・B5・B4・4koma・web）');
  const c=d.px?(v=>v):mm;
  const W=c(d.paper[0]),H=c(d.paper[1]),tw=c(d.trim[0]),th=c(d.trim[1]),iw=c(d.inner[0]),ih=c(d.inner[1]);
  const R=(w,h)=>({x:(W-w)/2,y:(H-h)/2,w,h});
  const bl=d.noBleed?0:mm(3);
  return{key,label:d.label,W,H,trim:R(tw,th),bleed:R(tw+bl*2,th+bl*2),inner:R(iw,ih),koma:d.koma||0,noBleed:!!d.noBleed};
}
let PAGE=null; // いまの原稿（ガイドの描画用）。保存ファイルには入らない
window.__mangaPage=()=>PAGE;

// ---- ガイドの描画（overlay に足す＝書き出しに出ない）----
function drawPageGuides(){
  if(!PAGE||typeof overlay==='undefined')return;
  if(Math.abs(PAGE.W-ART.w)>1||Math.abs(PAGE.H-ART.h)>1){PAGE=null;return;} // 紙の大きさを変えたらガイドは外す
  const g=document.createElementNS(NS,'g');g.setAttribute('class','manga-guides');g.setAttribute('pointer-events','none');
  const rect=(r,col,dash,id)=>{const e=document.createElementNS(NS,'rect');
    [['x',r.x],['y',r.y],['width',r.w],['height',r.h],['fill','none'],['stroke',col],['stroke-width',1],['vector-effect','non-scaling-stroke'],['data-manga-guide',id]].forEach(([k,v])=>e.setAttribute(k,v));
    if(dash)e.setAttribute('stroke-dasharray',dash);g.appendChild(e);};
  if(!PAGE.noBleed)rect(PAGE.bleed,'#e8590c','6 4','bleed');
  if(!PAGE.noBleed)rect(PAGE.trim,'#1971c2',null,'trim');
  rect(PAGE.inner,'#12b886','4 3','inner');
  overlay.insertBefore(g,overlay.firstChild);
}
const __render=render;
render=function(){
  try{autoPass();syncMasks();}catch(e){console.error('bk-manga clip',e);}
  const r=__render.apply(this,arguments);try{drawPageGuides();drawTipHandle();drawGutters();}catch(e){console.error('bk-manga',e);}return r;};

// ---- 図形づくりの下請け ----
const straight=(x,y)=>({x,y,inX:x,inY:y,outX:x,outY:y});
function addShape(o,name){
  const obj=Object.assign({id:nextId++,layerId:state.activeLayer},o);
  if(name)obj.name=name;
  if(state.animation)obj.frameIndex=state.animation.currentFrame;
  ensureLayerVisible(obj.layerId);state.paths.push(obj);return obj;}
const isPanel=p=>!!(p&&p.manga&&p.manga.kind==='panel');
const isBalloon=p=>!!(p&&p.manga&&p.manga.kind==='balloon');
const panels=()=>state.paths.filter(isPanel);
function panelPoly(p){return p.nodes.map(n=>({x:n.x,y:n.y}));}
function nextPanelName(){let mx=0;state.paths.forEach(p=>{const m=/^コマ(\d+)$/.exec(p.name||'');if(m&&isPanel(p))mx=Math.max(mx,+m[1]);});return'コマ'+(mx+1);}
function makePanel(poly,name,style){
  const o=Object.assign({nodes:poly.map(q=>straight(q.x,q.y)),closed:true,fill:'none',stroke:'#000000',width:+(mm(PANEL_MM)).toFixed(3),join:'miter',manga:{kind:'panel'}},style||{});
  return addShape(o,name||nextPanelName());}

// ---- 新しい原稿 ----
function newPage(key,withPanel){
  const G=pageGeom(key);
  pushUndo();
  restore(JSON.stringify({paths:[],layers:[{id:1,name:'レイヤー 1',visible:true}],activeLayer:1,dims:[],guides:[],art:{w:G.W,h:G.H},nextId:1,nextLayerId:2}));
  applyArtboard(G.W,G.H);
  PAGE=G;
  // 紙を白にする（書き出しの背景）
  const s=$$('exportBg');if(s&&s.querySelector('option[value="white"]'))s.value='white';
  let made=[];
  if(withPanel!==false){
    const r=G.inner;
    const first=makePanel([{x:r.x,y:r.y},{x:r.x+r.w,y:r.y},{x:r.x+r.w,y:r.y+r.h},{x:r.x,y:r.y+r.h}]);made=[first];
    if(G.koma>1){for(let i=1;i<G.koma;i++){const y=r.y+r.h*i/G.koma;splitPanels({x1:r.x-50,y1:y,x2:r.x+r.w+50,y2:y},{noUndo:true,only:null});}}
  }
  setSelection([]);render();
  if(typeof fitView==='function')fitView(0,0,G.W,G.H);
  setStatus('新しい原稿（'+G.label+'）。裁ち落とし（赤・点線）・仕上がり（青）・基本枠（緑・点線）は書き出しに出ません');
  return G;}

// ---- コマを線で分ける（枠線分割）----
function clipHalf(poly,keepFn,distFn){
  const out=[];
  for(let i=0;i<poly.length;i++){
    const a=poly[i],b=poly[(i+1)%poly.length],da=distFn(a),db=distFn(b),ia=keepFn(da),ib=keepFn(db);
    if(ia)out.push(a);
    if(ia!==ib){const t=(0-da)/(db-da);/* da→db で 0 を横切る点 */out.push({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t});}
  }
  return out;}
function polyArea(p){let s=0;for(let i=0;i<p.length;i++){const a=p[i],b=p[(i+1)%p.length];s+=a.x*b.y-b.x*a.y;}return Math.abs(s)/2;}
function dedupe(poly){const o=[];poly.forEach(q=>{const l=o[o.length-1];if(!l||Math.hypot(l.x-q.x,l.y-q.y)>0.01)o.push(q);});
  if(o.length>1&&Math.hypot(o[0].x-o[o.length-1].x,o[0].y-o[o.length-1].y)<=0.01)o.pop();return o;}
// 線 (x1,y1)-(x2,y2) で分ける。gapH・gapV は mm。分けたコマの id を返す
function splitPanels(L,opt){
  opt=opt||{};
  const gapH=mm(num(opt.gapH,GAP_H)),gapV=mm(num(opt.gapV,GAP_V));
  const len=Math.hypot(L.x2-L.x1,L.y2-L.y1);if(len<3)return{done:[],made:[]};
  const ux=(L.x2-L.x1)/len,uy=(L.y2-L.y1)/len,nx=-uy,ny=ux;
  const g=Math.hypot(gapV*Math.abs(ux),gapH*Math.abs(uy)); // 横線ならコマ間隔の縦、縦線なら横
  const dist=q=>(q.x-L.x1)*nx+(q.y-L.y1)*ny;
  let targets=opt.only?opt.only:(state.selectedPaths.map(pathById).filter(isPanel));
  if(!targets||!targets.length)targets=panels();
  // 線がまたぐコマだけ
  targets=targets.filter(p=>{const d=panelPoly(p).map(dist);return d.some(v=>v>g/2+0.01)&&d.some(v=>v<-g/2-0.01);});
  if(!targets.length)return{done:[],made:[]};
  if(!opt.noUndo)pushUndo();
  const made=[];
  targets.forEach(p=>{
    const poly=panelPoly(p);
    // 線から g/2 はなれた側だけ残す（すき間 = g）
    const A2=dedupe(clipHalf(poly,d=>d>=0,q=>dist(q)-g/2)),B2=dedupe(clipHalf(poly,d=>d>=0,q=>-dist(q)-g/2));
    if(A2.length<3||B2.length<3||polyArea(A2)<4||polyArea(B2)<4)return;
    const idx=state.paths.indexOf(p),style={fill:p.fill,stroke:p.stroke,width:p.width,join:p.join,layerId:p.layerId};
    const first=Object.assign({},p);
    // 元のコマは A 側に作り替える（名前・id は残す）。B 側を新しいコマとして足す
    p.nodes=A2.map(q=>straight(q.x,q.y));
    const o=makePanel(B2,undefined,style);
    state.paths.splice(state.paths.indexOf(o),1);state.paths.splice(idx+1,0,o);
    made.push(p.id,o.id);
    // 分ける前のコマに入っていた絵は、中心のある方のコマに入れ直す
    const pm=panelMask(p);
    if(pm){const cache=new Map();state.paths.slice().forEach(q=>{if(q.clipBy!==pm.id)return;const c=centerOf(q,cache);
      if(inPoly(B2,c.x,c.y))putIn(q,o,!!q.mangaAuto);});}
  });
  if(!opt.noRender){render();}
  return{done:targets.map(p=>p.id),made};}

// ---- コマで切り抜く（コマの形に付いてくる切り抜き）----
// コマごとに見えない切り抜きの形（clipMask・mangaMaskOf=コマのid）を1つ持ち、描画のたびにコマの形を写す。
// 中身は clipBy でその形を指す。mangaAuto=true（自動で入った）／'out'（コマの外へ動かした）、mangaFree=true（「コマから出す」で出した）。
let autoClip=(()=>{try{return localStorage.getItem('bkMangaAutoClip')!=='0';}catch(_){return true;}})();
const seen=new Set();let restoring=false;
function panelMask(panel,create){
  let m=state.paths.find(q=>q.clipMask&&q.mangaMaskOf===panel.id);if(m||!create)return m||null;
  m={id:nextId++,name:(panel.name||'コマ')+'の切り抜き',nodes:JSON.parse(JSON.stringify(panel.nodes)),closed:true,fill:'none',stroke:'none',width:1,clipMask:true,layerId:panel.layerId,mangaMaskOf:panel.id};
  if(panel.subpaths)m.subpaths=JSON.parse(JSON.stringify(panel.subpaths));
  state.paths.splice(Math.max(0,state.paths.indexOf(panel)),0,m);seen.add(m.id);return m;}
function inPoly(P,x,y){let c=false;for(let i=0,j=P.length-1;i<P.length;j=i++){const a=P[i],b=P[j];if((a.y>y)!==(b.y>y)&&x<(b.x-a.x)*(y-a.y)/(b.y-a.y)+a.x)c=!c;}return c;}
function panelAt(x,y){const ps=panels();for(let i=ps.length-1;i>=0;i--){if(inPoly(panelPoly(ps[i]),x,y))return ps[i];}return null;}
const ownMask=p=>{const m=p&&p.clipBy!=null?pathById(p.clipBy):null;return m&&m.mangaMaskOf!=null?m:null;};
// 自動で入れてよい図形（フキダシ・文字・つなぐ線・コマ・固定した図形・自分で切り抜いた図形は入れない）
function clippable(p){if(!p||isPanel(p)||p.manga||p.clipMask||p.mangaFree||p.locked||p.conn)return false;
  if(typeof isText==='function'&&isText(p))return false;
  if(p.clipBy!=null&&!ownMask(p))return false;return true;}
// 中身を1つコマに入れる。中身はコマの枠線のすぐ後ろへ回す（フキダシは枠線より前のまま）
function putIn(p,panel,auto){
  const m=panelMask(panel,true);p.clipBy=m.id;
  if(auto)p.mangaAuto=true;else delete p.mangaAuto;
  const ip=state.paths.indexOf(panel),i=state.paths.indexOf(p);
  if(i>ip){state.paths.splice(i,1);state.paths.splice(state.paths.indexOf(panel),0,p);}}
function centerOf(p,cache){
  if(p.groupId!=null){if(!cache.has(p.groupId)){let l=1e9,t=1e9,r=-1e9,b=-1e9;state.paths.forEach(q=>{if(q.groupId===p.groupId&&!q.clipMask){const k=bboxOfPath(q);l=Math.min(l,k.l);t=Math.min(t,k.t);r=Math.max(r,k.r);b=Math.max(b,k.b);}});cache.set(p.groupId,{x:(l+r)/2,y:(t+b)/2});}return cache.get(p.groupId);}
  const k=bboxOfPath(p);return{x:(k.l+k.r)/2,y:(k.t+k.b)/2};}
// 描画のたび: 新しく出てきた図形と、選んで動かしている図形を、中心のあるコマに入れる
function autoPass(){
  const fresh=[];state.paths.forEach(p=>{if(!seen.has(p.id)){seen.add(p.id);fresh.push(p);}});
  if(restoring||!autoClip||state.animation)return;
  const ps=panels();if(!ps.length)return;
  const sel=new Set(state.selectedPaths),fs=new Set(fresh);
  const cache=new Map();
  state.paths.slice().forEach(p=>{
    const isFresh=fs.has(p);
    if(!isFresh){
      if(!sel.has(p.id)||!p.mangaAuto)return;
      // ⌥⌘7 などで切り抜きを外された（自動で入れた印だけ残っている）→ 外したままにする
      if(p.mangaAuto===true&&!ownMask(p)){delete p.mangaAuto;p.mangaFree=true;return;}
    }
    if(!clippable(p))return;
    const c=centerOf(p,cache),pn=panelAt(c.x,c.y),cur=ownMask(p);
    if(pn&&cur&&cur.mangaMaskOf===pn.id)return;
    if(pn)putIn(p,pn,true);
    else if(cur&&p.mangaAuto){delete p.clipBy;p.mangaAuto='out';}
  });}
// コマの形を切り抜きの形に写す。コマが消えた・中身が無くなった切り抜きは片付ける
function syncMasks(){
  const used=new Set();state.paths.forEach(p=>{if(p.clipBy!=null)used.add(p.clipBy);});
  const drop=new Set();
  state.paths.forEach(m=>{if(m.mangaMaskOf==null)return;
    const pn=pathById(m.mangaMaskOf);
    if(!m.clipMask||!pn||!isPanel(pn)||!used.has(m.id)){drop.add(m.id);return;}
    const s=JSON.stringify(pn.nodes||null);if(JSON.stringify(m.nodes||null)!==s)m.nodes=JSON.parse(s);
    if(pn.subpaths){const t=JSON.stringify(pn.subpaths);if(JSON.stringify(m.subpaths||null)!==t)m.subpaths=JSON.parse(t);}else if(m.subpaths)delete m.subpaths;
    m.closed=true;});
  if(!drop.size)return;
  for(let i=state.paths.length-1;i>=0;i--)if(drop.has(state.paths[i].id))state.paths.splice(i,1);
  state.paths.forEach(p=>{if(p.clipBy!=null&&drop.has(p.clipBy)){delete p.clipBy;if(p.mangaAuto)p.mangaAuto='out';}});}
function clipIntoPanel(panel,contentIds,opt){
  if(!isPanel(panel))throw new Error('コマを選んでください');
  const ids=contentIds.filter(id=>{const p=pathById(id);return p&&!isPanel(p)&&!p.clipMask;});
  if(!ids.length)throw new Error('コマの中に入れる図形を選んでください');
  if(!(opt&&opt.noUndo))pushUndo();
  ids.forEach(id=>{const p=pathById(id);delete p.mangaFree;putIn(p,panel,false);});
  render();
  return{mask:panelMask(panel).id,count:ids.length};}
// 選んだ図形をコマから出す（はみ出して見せたい時。自動でも戻らない）
function releaseFromPanel(ids){
  let n=0;ids.forEach(id=>{const p=pathById(id);if(!p||!ownMask(p))return;delete p.clipBy;delete p.mangaAuto;p.mangaFree=true;n++;});
  return n;}
// いまある絵を、中心のあるコマに入れる（「コマから出す」で出したものは除く）
function clipAllNow(){
  const cache=new Map();let n=0;
  state.paths.slice().forEach(p=>{if(!clippable(p)||ownMask(p))return;const c=centerOf(p,cache),pn=panelAt(c.x,c.y);if(pn){putIn(p,pn,true);n++;}});
  return n;}
function setAutoClip(on){autoClip=!!on;try{localStorage.setItem('bkMangaAutoClip',on?'1':'0');}catch(_){}const c=$$('mgAuto');if(c)c.checked=autoClip;}
// AI の命令（BK_CMD）は描画を呼ばないことがあるので、状態を写す時（Undo・命令の終わり）にも切り抜きを整える
const __snapshot=snapshot;
snapshot=function(){if(!restoring){try{autoPass();syncMasks();}catch(e){console.error('bk-manga clip',e);}}return __snapshot.apply(this,arguments);};
const __restore=restore;
restore=function(){restoring=true;try{return __restore.apply(this,arguments);}finally{seen.clear();state.paths.forEach(p=>seen.add(p.id));restoring=false;}};

// ---- コマの境目（すき間）を動かす ----
// 向かい合う2つのコマの辺が平行で、間が20mm以内なら「境目」とみなす。同じ境目に並ぶ辺は、重なりでつないで1つの境目にする。
// 境目を動かすと、両側の辺が同じだけ平行に動く（すき間は変わらない）。辺の端の点は、となりの辺の上をすべらせる（となりの辺の向きは変わらない）。
const GUT_MAX=20;
function polyCentroid(P){let x=0,y=0;P.forEach(q=>{x+=q.x;y+=q.y;});return{x:x/P.length,y:y/P.length};}
function signedArea(P){let s=0;for(let i=0;i<P.length;i++){const a=P[i],b=P[(i+1)%P.length];s+=a.x*b.y-b.x*a.y;}return s/2;}
function findGutters(){
  const ps=panels().filter(p=>!p.subpaths&&p.nodes&&p.nodes.length>=3);
  const E=[];
  ps.forEach(p=>{const P=panelPoly(p),c=polyCentroid(P);
    for(let i=0;i<P.length;i++){const a=P[i],b=P[(i+1)%P.length],L=Math.hypot(b.x-a.x,b.y-a.y);if(L<2)continue;E.push({p,i,n:P.length,a,b,ux:(b.x-a.x)/L,uy:(b.y-a.y)/L,c});}});
  const pairs=[];
  for(let i=0;i<E.length;i++)for(let j=i+1;j<E.length;j++){
    const e=E[i],f=E[j];if(e.p===f.p||Math.abs(e.ux*f.uy-e.uy*f.ux)>0.02)continue;
    let nx=-e.uy,ny=e.ux;if(nx<-1e-9||(Math.abs(nx)<=1e-9&&ny<0)){nx=-nx;ny=-ny;}
    const ce=nx*e.a.x+ny*e.a.y,cf=nx*f.a.x+ny*f.a.y;
    if(Math.abs((nx*e.b.x+ny*e.b.y)-ce)>0.5||Math.abs((nx*f.b.x+ny*f.b.y)-cf)>0.5)continue;
    const d=Math.abs(cf-ce);if(d<0.3||d>mm(GUT_MAX))continue;
    const lo=ce<cf?e:f,hi=ce<cf?f:e,clo=Math.min(ce,cf),chi=Math.max(ce,cf);
    if(nx*lo.c.x+ny*lo.c.y>=clo||nx*hi.c.x+ny*hi.c.y<=chi)continue; // コマが境目の外側にある
    const tx=ny,ty=-nx,tp=q=>tx*q.x+ty*q.y;
    const l0=Math.min(tp(lo.a),tp(lo.b)),l1=Math.max(tp(lo.a),tp(lo.b)),h0=Math.min(tp(hi.a),tp(hi.b)),h1=Math.max(tp(hi.a),tp(hi.b));
    if(Math.min(l1,h1)-Math.max(l0,h0)<1)continue;                    // 向かい合っていない
    pairs.push({nx,ny,tx,ty,clo,chi,lo,hi});}
  // 辺を共有するものをまとめる
  const par=pairs.map((_,i)=>i),find=i=>par[i]===i?i:(par[i]=find(par[i]));
  const byEdge=new Map();
  pairs.forEach((q,i)=>[q.lo,q.hi].forEach(e=>{if(byEdge.has(e))par[find(i)]=find(byEdge.get(e));else byEdge.set(e,i);}));
  const groups=new Map();
  pairs.forEach((q,i)=>{const r=find(i);if(!groups.has(r))groups.set(r,{nx:q.nx,ny:q.ny,tx:q.tx,ty:q.ty,clo:0,chi:0,k:0,lo:new Set(),hi:new Set()});
    const g=groups.get(r);g.lo.add(q.lo);g.hi.add(q.hi);g.clo+=q.clo;g.chi+=q.chi;g.k++;});
  return[...groups.values()].map(g=>{g.clo/=g.k;g.chi/=g.k;
    let t0=1e9,t1=-1e9;[...g.lo,...g.hi].forEach(e=>[e.a,e.b].forEach(q=>{const t=g.tx*q.x+g.ty*q.y;t0=Math.min(t0,t);t1=Math.max(t1,t);}));
    g.t0=t0;g.t1=t1;
    g.panels=[...new Set([...g.lo,...g.hi].map(e=>e.p))];
    g.loNames=[...new Set([...g.lo].map(e=>e.p.name))];g.hiNames=[...new Set([...g.hi].map(e=>e.p.name))];
    return g;});}
function gutterZone(g,dl){const P=(c,t)=>({x:c*g.nx+t*g.tx,y:c*g.ny+t*g.ty});dl=dl||0;
  return[P(g.clo+dl,g.t0),P(g.clo+dl,g.t1),P(g.chi+dl,g.t1),P(g.chi+dl,g.t0)];}
// 境目 g を、法線の向きに dl だけ動かした各コマの形（動かせない時は null）
function movedPolys(g,orig,dl){
  const mv=new Map();
  [...g.lo,...g.hi].forEach(e=>{if(!mv.has(e.p))mv.set(e.p,new Set());const s=mv.get(e.p);s.add(e.i);s.add((e.i+1)%e.n);});
  const out=new Map();
  for(const [p,M] of mv){
    const P=orig.get(p),n=P.length,Q=P.map(q=>({x:q.x,y:q.y}));
    for(const k of M){
      const V=P[k],prev=(k+n-1)%n,next=(k+1)%n;
      const o=!M.has(prev)?prev:(!M.has(next)?next:-1);
      if(o<0){Q[k]={x:V.x+g.nx*dl,y:V.y+g.ny*dl};continue;}
      const O=P[o],wx=V.x-O.x,wy=V.y-O.y,nw=g.nx*wx+g.ny*wy;
      if(Math.abs(nw)<1e-6){Q[k]={x:V.x+g.nx*dl,y:V.y+g.ny*dl};continue;}
      const s=(g.nx*V.x+g.ny*V.y+dl-(g.nx*O.x+g.ny*O.y))/nw;
      if(s<0.05)return null;                                       // となりの角を越える
      Q[k]={x:O.x+wx*s,y:O.y+wy*s};}
    const a0=signedArea(P),a1=signedArea(Q);
    if(Math.sign(a0)!==Math.sign(a1)||Math.abs(a1)<mm(5)*mm(5))return null;
    out.set(p,Q);}
  return out;}
function applyPolys(m){for(const [p,Q] of m)p.nodes=Q.map(q=>straight(q.x,q.y));}
function moveGutter(g,dl,opt){
  const orig=new Map(g.panels.map(p=>[p,panelPoly(p)]));
  const m=movedPolys(g,orig,dl);if(!m)return false;
  if(!(opt&&opt.noUndo))pushUndo();applyPolys(m);render();return true;}
let gutterOn=(()=>{try{return localStorage.getItem('bkMangaGutter')!=='0';}catch(_){return true;}})();
let gutDrag=null;
function drawGutters(){
  if(typeof overlay==='undefined'||state.tool!=='select'||state.draft||state.animation)return;
  if(gutDrag){const z=gutterZone(gutDrag.g,gutDrag.dl);const e=document.createElementNS(NS,'polygon');
    [['points',z.map(q=>q.x+','+q.y).join(' ')],['fill','rgba(232,89,12,.35)'],['pointer-events','none'],['data-manga-gutter','drag']].forEach(([k,v])=>e.setAttribute(k,v));overlay.appendChild(e);return;}
  if(!gutterOn||!panels().length)return;
  findGutters().forEach((g,gi)=>{
    const z=gutterZone(g),e=document.createElementNS(NS,'polygon');
    const cur=Math.abs(g.nx)>0.92?'col-resize':(Math.abs(g.ny)>0.92?'row-resize':'move');
    [['points',z.map(q=>q.x+','+q.y).join(' ')],['fill','rgba(232,89,12,0)'],['data-manga-gutter',gi],['style','cursor:'+cur+';pointer-events:all']].forEach(([k,v])=>e.setAttribute(k,v));
    e.addEventListener('pointerenter',()=>{e.setAttribute('fill','rgba(232,89,12,.25)');setStatus('ドラッグでコマの境目を動かす（すき間はそのまま。'+g.loNames.join('・')+' ／ '+g.hiNames.join('・')+'）');});
    e.addEventListener('pointerleave',()=>e.setAttribute('fill','rgba(232,89,12,0)'));
    e.addEventListener('pointerdown',ev=>{
      if(ev.button!==0)return;ev.stopPropagation();ev.preventDefault();
      const p0=point(ev),orig=new Map(g.panels.map(p=>[p,panelPoly(p)]));
      pushUndo();gutDrag={g,dl:0,p0,orig};
      const mv=m=>{const p=point(m);const dl=(p.x-p0.x)*g.nx+(p.y-p0.y)*g.ny;const r=movedPolys(g,orig,dl);
        if(r){applyPolys(r);gutDrag.dl=dl;}render();
        setStatus('コマの境目を動かしています（'+(gutDrag.dl/MM).toFixed(1)+'mm。すき間 '+((g.chi-g.clo)/MM).toFixed(1)+'mm のまま）');};
      const up=()=>{window.removeEventListener('pointermove',mv,true);window.removeEventListener('pointerup',up,true);
        const moved=gutDrag&&Math.abs(gutDrag.dl)>0.01;gutDrag=null;
        if(!moved){undoStack.pop();if(typeof updateUndo==='function')updateUndo();}
        render();setStatus(moved?'コマの境目を動かした（Undoで戻せる）':'');};
      window.addEventListener('pointermove',mv,true);window.addEventListener('pointerup',up,true);});
    overlay.appendChild(e);});}

function setPanelWidth(mmv){
  const w=Math.max(0.05,mm(mmv));const ps=panels();if(!ps.length)return 0;
  pushUndo();ps.forEach(p=>{p.width=+w.toFixed(3);});render();return ps.length;}

// ==== フキダシ ====
const STYLES={ellipse:'楕円',round:'角丸四角',spiky:'ギザギザ（叫び）',cloud:'もくもく（考え）',hand:'手書き風'};
const FIT={ellipse:1.42,round:1.22,spiky:1.5,cloud:1.5,hand:1.45};
function rng(seed){let s=(seed||1)>>>0||1;return()=>{s=(s*1664525+1013904223)>>>0;return s/4294967296;};}
function ellNodes(cx,cy,rx,ry){const k=.5523;return[
  {x:cx+rx,y:cy,inX:cx+rx,inY:cy-k*ry,outX:cx+rx,outY:cy+k*ry},{x:cx,y:cy+ry,inX:cx+k*rx,inY:cy+ry,outX:cx-k*rx,outY:cy+ry},
  {x:cx-rx,y:cy,inX:cx-rx,inY:cy+k*ry,outX:cx-rx,outY:cy-k*ry},{x:cx,y:cy-ry,inX:cx-k*rx,inY:cy-ry,outX:cx+k*rx,outY:cy-ry}];}
function smoothClosed(pts,t){const n=pts.length;return pts.map((p,i)=>{const a=pts[(i+n-1)%n],b=pts[(i+1)%n];const dx=(b.x-a.x)*t,dy=(b.y-a.y)*t;
  return{x:p.x,y:p.y,inX:p.x-dx,inY:p.y-dy,outX:p.x+dx,outY:p.y+dy};});}
function bodyParts(m){
  const {cx,cy,rx,ry}=m;
  if(m.style==='ellipse')return[{closed:true,nodes:ellNodes(cx,cy,rx,ry)}];
  if(m.style==='round'){const r=Math.min(rx,ry)*.55;return[{closed:true,nodes:rectShapeNodes({type:'rect',cx,cy,w:rx*2,h:ry*2,cornerR:r,rot:0})}];}
  if(m.style==='spiky'){const R=rng(m.seed),n=24,pts=[];for(let i=0;i<n;i++){const a=-Math.PI/2+i/n*Math.PI*2,out=i%2===0,k=out?1.18+R()*.14:.86+R()*.06;pts.push(straight(cx+Math.cos(a)*rx*k,cy+Math.sin(a)*ry*k));}return[{closed:true,nodes:pts}];}
  if(m.style==='cloud'){
    const per=Math.PI*(3*(rx+ry)-Math.sqrt((3*rx+ry)*(rx+3*ry))),n=Math.max(10,Math.min(22,Math.round(per/(Math.min(rx,ry)*.6)))),pts=[];
    const px=i=>({x:cx+Math.cos(i/n*Math.PI*2)*rx*.93,y:cy+Math.sin(i/n*Math.PI*2)*ry*.93});
    const chord=per/n,h=chord*.5;
    const mid=i=>{const a=(i+.5)/n*Math.PI*2,vx=Math.cos(a)/rx,vy=Math.sin(a)/ry,l=Math.hypot(vx,vy);return{x:vx/l,y:vy/l};};
    for(let i=0;i<n;i++){const P=px(i),mp=mid((i+n-1)%n),mn=mid(i);pts.push({x:P.x,y:P.y,inX:P.x+mp.x*h,inY:P.y+mp.y*h,outX:P.x+mn.x*h,outY:P.y+mn.y*h});}
    return[{closed:true,nodes:pts}];}
  // hand: ゆがんだ楕円（番号 seed で毎回同じ形）
  const R=rng(m.seed||7),n=12,pts=[];for(let i=0;i<n;i++){const a=i/n*Math.PI*2,k=1+(R()-.5)*.14;pts.push({x:cx+Math.cos(a)*rx*k,y:cy+Math.sin(a)*ry*k*(1+(R()-.5)*.06)});}
  return[{closed:true,nodes:smoothClosed(pts,.17)}];}
function tailTriangle(m){
  const t0=Math.atan2((m.tipy-m.cy)/m.ry,(m.tipx-m.cx)/m.rx),d=Math.min(.3,Math.max(.16,Math.min(m.rx,m.ry)/Math.max(m.rx,m.ry)*.3));
  const k=.86,P=a=>straight(m.cx+Math.cos(a)*m.rx*k,m.cy+Math.sin(a)*m.ry*k);
  return[P(t0-d),straight(m.tipx,m.tipy),P(t0+d)];}
function tailCircles(m){
  const t0=Math.atan2((m.tipy-m.cy)/m.ry,(m.tipx-m.cx)/m.rx),ex=m.cx+Math.cos(t0)*m.rx,ey=m.cy+Math.sin(t0)*m.ry;
  const R=Math.min(m.rx,m.ry),dist=Math.hypot(m.tipx-ex,m.tipy-ey);if(dist<R*.2)return[];
  const dx=(m.tipx-ex)/dist,dy=(m.tipy-ey)/dist;
  return[[.38,R*.16],[.85,R*.09]].map(([f,r])=>({closed:true,nodes:ellNodes(ex+dx*dist*f,ey+dy*dist*f,r,r)}));}
function balloonParts(m){
  const body=bodyParts(m);
  if(m.style==='cloud')return body.concat(tailCircles(m));
  if(!booleanScope)return body;
  // しっぽとの合体は既存のパス演算（paper の unite。booleanOp('union') と同じ処理）
  try{
    booleanScope.activate();booleanScope.project.clear();
    const a=toPaperPath({nodes:body[0].nodes,closed:true}),b=toPaperPath({nodes:tailTriangle(m),closed:true});
    const u=a.unite(b,{insert:false,trace:true});const parts=fromPaperPath(u);
    return parts.length?parts:body;
  }catch(e){console.error(e);return body;}}
function applyParts(b){
  const parts=balloonParts(b.manga);
  if(parts.length===1){b.nodes=parts[0].nodes;b.closed=true;delete b.subpaths;}
  else{b.subpaths=parts;delete b.nodes;delete b.closed;}}
async function verticalText(text,cx,cy,size,layerId){
  const key=currentFontKey,fo=await ensureFont(key);
  const o={id:nextId++,type:'text',text,x:cx,y:cy,size,letterSpacing:0,lineHeight:1.3,vertical:true,align:'start',fontKey:key,fill:'#000000',stroke:'none',width:1,layerId};
  if(state.animation)o.frameIndex=state.animation.currentFrame;
  o.cmds=textCmds(fo,o);
  const centre=()=>{const b=bboxOfPath(o);return{x:(b.l+b.r)/2,y:(b.t+b.b)/2,w:b.r-b.l,h:b.b-b.t};};
  let c=centre();o.x+=cx-c.x;o.y+=cy-c.y;o.cmds=textCmds(fo,o);
  return o;}
async function fitBalloon(b,t){
  if(!t)t=pathById(b.manga.textId);if(!t)throw new Error('このフキダシには文字がありません');
  const fo=await ensureFont(t.fontKey||currentFontKey),m=b.manga,k=FIT[m.style]||1.4;
  const bb=bboxOfPath(t),w=bb.r-bb.l,h=bb.b-bb.t,cx=(bb.l+bb.r)/2,cy=(bb.t+bb.b)/2;
  m.cx=cx;m.cy=cy; // しっぽの先は今の位置のまま
  m.rx=Math.max(24,w/2*k+10);m.ry=Math.max(24,h/2*k+10);
  applyParts(b);render();return{rx:m.rx,ry:m.ry};}
async function makeBalloon(o){
  const style=STYLES[o.style]?o.style:'ellipse';
  const cx=num(o.cx,ART.w/2),cy=num(o.cy,ART.h/2);
  let rx=num(o.rx,90),ry=num(o.ry,70);
  const m={kind:'balloon',style,cx,cy,rx,ry,tipx:num(o.tipx,cx-rx*.45),tipy:num(o.tipy,cy+ry*1.55),seed:num(o.seed,Math.floor(Math.random()*9000)+1)};
  const b=addShape({nodes:[],closed:true,fill:'#ffffff',stroke:'#000000',width:num(o.width,2.5),join:'round',manga:m},o.name||('フキダシ'+(state.paths.filter(isBalloon).length+1)));
  applyParts(b);
  let t=null;
  if(o.text&&String(o.text).trim()){
    t=await verticalText(String(o.text),cx,cy,num(o.size,26),b.layerId);t.name=(b.name||'フキダシ')+'の文字';
    state.paths.push(t);m.textId=t.id;
    await fitBalloon(b,t);
    // 文字が見えるように、重なりは文字を前に
  }
  return{b,t};}

// ---- しっぽの先をドラッグ ----
let tipHandle=null;
function drawTipHandle(){
  tipHandle=null;
  if(state.selectedPaths.length!==1||typeof overlay==='undefined')return;
  const b=pathById(state.selectedPaths[0]);if(!isBalloon(b))return;
  const m=b.manga,k=state.view.w/1200,c=document.createElementNS(NS,'circle');
  [['cx',m.tipx],['cy',m.tipy],['r',7*k],['fill','#e8590c'],['stroke','#fff'],['stroke-width',2*k],['data-manga-tip',b.id],['style','cursor:move;pointer-events:all']].forEach(([a,v])=>c.setAttribute(a,v));
  c.addEventListener('pointerdown',e=>{
    e.stopPropagation();e.preventDefault();
    pushUndo();
    const mv=ev=>{const p=point(ev);m.tipx=p.x;m.tipy=p.y;applyParts(b);render();setStatus('しっぽの先を動かしています');};
    const up=()=>{window.removeEventListener('pointermove',mv);window.removeEventListener('pointerup',up);setStatus('しっぽの先を動かした（Undoで戻せる）');};
    window.addEventListener('pointermove',mv);window.addEventListener('pointerup',up);
  });
  overlay.appendChild(c);tipHandle=c;}

// ==== 画面（右パネル）====
let splitArmed=false,splitDrag=null;
function toast(s){try{setStatus(s);}catch(_){}}
function buildPanel(){
  const pane=document.querySelector('#panel .ppane[data-ppane="draw"]');if(!pane||$$('mangaSec'))return;
  const sec=document.createElement('section');sec.id='mangaSec';
  sec.innerHTML=`<h2>漫画</h2>
  <div class="row"><button id="mgNewPage" title="原稿用紙（A4・B5・B4・四コマ・ウェブ）を選んで、新しい原稿を作る。いまの絵は消える（Undoで戻せる）">新しい原稿…</button></div>
  <div class="row"><button id="mgPanel" title="基本枠いっぱいのコマを1つ作る">コマを作る</button>
  <button id="mgSplit" title="押してから、分けたい所をドラッグでなぞる。選んだコマ（なければ線がまたぐコマ全部）が、すき間をあけて2つに分かれる。斜めでもよい">なぞって分ける</button></div>
  <div class="row"><label title="コマとコマのすき間（mm）">間隔 横 <input id="mgGapH" type="number" value="5" min="0" step="0.5" style="width:46px"></label>
  <label>縦 <input id="mgGapV" type="number" value="2.5" min="0" step="0.5" style="width:46px"></label></div>
  <div class="row"><label title="選択ツール（V）の時、コマとコマのすき間をドラッグすると、両側のコマがすき間を保ったまま一緒に動く"><input id="mgGut" type="checkbox"> すき間をドラッグして境目を動かす</label></div>
  <div class="row"><label title="コマの中に描いた絵（中心がコマの中にある図形）は、コマの形で切り抜かれ、はみ出た所が見えなくなる。コマの形を変えると切り抜きも付いてくる。フキダシ・文字は切り抜かない"><input id="mgAuto" type="checkbox"> 描いた絵をコマで切り抜く</label></div>
  <div class="row"><button id="mgClip" title="コマ1つと、中に入れたい図形を選んで押す。コマの形で切り抜く。コマの形を変えると切り抜きも付いてくる">コマの中に入れる</button>
  <button id="mgOut" title="選んだ図形をコマの切り抜きから出す（わざとコマからはみ出させたい時）。自動でも戻らない">コマから出す</button></div>
  <div class="row"><button id="mgClipAll" title="いまある絵を、中心のあるコマで切り抜く（「コマから出す」で出したものは除く）">いまある絵をコマに収める</button></div>
  <div class="row"><label title="すべてのコマの線の太さ（mm）">コマの線 <input id="mgPW" type="number" value="0.8" min="0.1" step="0.1" style="width:52px"> mm</label>
  <button id="mgPWApply">全部に反映</button></div>
  <div class="row"><select id="mgBStyle" style="flex:1">${Object.keys(STYLES).map(k=>`<option value="${k}">${STYLES[k]}</option>`).join('')}</select></div>
  <div class="row"><textarea id="mgBText" rows="3" placeholder="セリフ（縦書き。改行で次の行）" style="width:100%;box-sizing:border-box;font-size:12px"></textarea></div>
  <div class="row"><button id="mgBalloon" title="選んだコマの中央（なければ紙の中央）にフキダシを置く。しっぽの先のオレンジの点をドラッグして向きを変える">フキダシを置く</button>
  <button id="mgFit" title="フキダシと文字を選んで押す（フキダシだけでもよい）。文字の量に合わせて大きさを決める">文字に合わせる</button></div>
  <div class="row"><button id="mgMat" title="選んだ図形を素材として登録する（このブラウザに残る）">素材に登録</button></div>
  <div id="mgMatList" class="row" style="flex-wrap:wrap;gap:4px"></div>`;
  pane.appendChild(sec);
  $$('mgNewPage').onclick=openPageDialog;
  $$('mgPanel').onclick=()=>{if(!PAGE&&!panels().length){const r={x:ART.w*.08,y:ART.h*.08,w:ART.w*.84,h:ART.h*.84};pushUndo();const p=makePanel([{x:r.x,y:r.y},{x:r.x+r.w,y:r.y},{x:r.x+r.w,y:r.y+r.h},{x:r.x,y:r.y+r.h}]);setSelection([p.id]);return;}
    const r=PAGE?PAGE.inner:{x:ART.w*.08,y:ART.h*.08,w:ART.w*.84,h:ART.h*.84};pushUndo();const p=makePanel([{x:r.x,y:r.y},{x:r.x+r.w,y:r.y},{x:r.x+r.w,y:r.y+r.h},{x:r.x,y:r.y+r.h}]);setSelection([p.id]);toast('コマを作った');};
  $$('mgSplit').onclick=()=>{splitArmed=!splitArmed;$$('mgSplit').classList.toggle('on',splitArmed);toast(splitArmed?'分けたい所をドラッグでなぞってください（もう一度押すとやめる）':'やめた');};
  $$('mgClip').onclick=()=>{try{const sel=state.selectedPaths.map(pathById).filter(Boolean),pn=sel.filter(isPanel);if(pn.length!==1)throw new Error('コマを1つと、中に入れる図形を選んでください');
    clipIntoPanel(pn[0],sel.filter(p=>!isPanel(p)).map(p=>p.id));toast('コマの中に入れた');}catch(e){toast(e.message);}};
  $$('mgGut').checked=gutterOn;$$('mgGut').onchange=()=>{gutterOn=$$('mgGut').checked;try{localStorage.setItem('bkMangaGutter',gutterOn?'1':'0');}catch(_){}render();};
  $$('mgAuto').checked=autoClip;$$('mgAuto').onchange=()=>{setAutoClip($$('mgAuto').checked);toast(autoClip?'これから描く絵はコマで切り抜く':'自動で切り抜くのをやめた（今ある切り抜きはそのまま）');};
  $$('mgOut').onclick=()=>{const ids=state.selectedPaths.slice();if(!ids.length){toast('コマから出す図形を選んでください');return;}pushUndo();const n=releaseFromPanel(ids);if(!n){undoStack.pop();if(typeof updateUndo==='function')updateUndo();toast('選んだ図形はコマに入っていません');return;}render();toast(n+'個をコマから出した（はみ出して見える）');};
  $$('mgClipAll').onclick=()=>{pushUndo();const n=clipAllNow();if(!n){undoStack.pop();if(typeof updateUndo==='function')updateUndo();toast('コマに入れる絵がありません');return;}render();toast(n+'個をコマで切り抜いた');};
  $$('mgPWApply').onclick=()=>{const n=setPanelWidth(num($$('mgPW').value,.8));toast(n?n+'個のコマの線を '+$$('mgPW').value+'mm にした':'コマがありません');};
  $$('mgBalloon').onclick=async()=>{
    try{pushUndo();const sp=state.selectedPaths.map(pathById).find(isPanel);let cx=ART.w/2,cy=ART.h/2;
      if(sp){const bb=bboxOfPath(sp);cx=(bb.l+bb.r)/2;cy=(bb.t+bb.b)/2;}
      const {b}=await makeBalloon({style:$$('mgBStyle').value,cx,cy,text:$$('mgBText').value});setSelection([b.id]);toast('フキダシを置いた。オレンジの点をドラッグするとしっぽが動く');}
    catch(e){toast(e.message);}};
  $$('mgFit').onclick=async()=>{
    try{const sel=state.selectedPaths.map(pathById).filter(Boolean);let b=sel.find(isBalloon),t=sel.find(p=>p.type==='text');
      if(!b)throw new Error('フキダシを選んでください');
      if(t&&!b.manga.textId)b.manga.textId=t.id;
      pushUndo();await fitBalloon(b,t||undefined);toast('文字に合わせて大きさを決めた');}catch(e){toast(e.message);}};
  $$('mgMat').onclick=()=>{if(!state.selectedPaths.length){toast('素材にする図形を選んでください');return;}saveMaterial();};
  renderMaterials();
  // メニュー
  const clr=$$('clear');if(clr&&!$$('mgMenuNew')){const b=document.createElement('button');b.id='mgMenuNew';b.textContent='新しい原稿…';b.title='漫画の原稿用紙（A4・B5・B4・四コマ・ウェブ）';b.onclick=openPageDialog;clr.parentNode.insertBefore(b,clr.nextSibling);}
}

// なぞって分ける（svg の捕捉段階で受ける）
function installSplitDrag(){
  svg.addEventListener('pointerdown',e=>{
    if(!splitArmed||e.button!==0)return;
    e.stopPropagation();e.preventDefault();
    const p0=point(e);splitDrag={x1:p0.x,y1:p0.y,x2:p0.x,y2:p0.y,line:null};
    const ln=document.createElementNS(NS,'line');[['stroke','#e8590c'],['stroke-width',2],['stroke-dasharray','6 4'],['vector-effect','non-scaling-stroke'],['pointer-events','none']].forEach(([k,v])=>ln.setAttribute(k,v));
    overlay.appendChild(ln);splitDrag.line=ln;
    const mv=ev=>{const p=point(ev);splitDrag.x2=p.x;splitDrag.y2=p.y;ln.setAttribute('x1',splitDrag.x1);ln.setAttribute('y1',splitDrag.y1);ln.setAttribute('x2',p.x);ln.setAttribute('y2',p.y);};
    const up=()=>{window.removeEventListener('pointermove',mv,true);window.removeEventListener('pointerup',up,true);
      const d=splitDrag;splitDrag=null;if(d.line.parentNode)d.line.remove();
      splitArmed=false;$$('mgSplit').classList.remove('on');
      const r=splitPanels(d,{gapH:num($$('mgGapH').value,GAP_H),gapV:num($$('mgGapV').value,GAP_V)});
      toast(r.made.length?'コマを分けた':'線がコマをまたいでいません（コマの端から端までなぞってください）');};
    window.addEventListener('pointermove',mv,true);window.addEventListener('pointerup',up,true);
  },true);
}

// 原稿の小窓
function openPageDialog(){
  if($$('mgDlg'))return;
  const d=document.createElement('div');d.id='mgDlg';
  d.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:9999;display:flex;align-items:center;justify-content:center';
  const keys=Object.keys(PAGES);
  d.innerHTML=`<div style="background:#fff;color:#111;border-radius:10px;padding:18px 20px;min-width:340px;font:13px sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.3)">
   <div style="font-weight:700;font-size:15px;margin-bottom:10px">新しい原稿</div>
   <div id="mgDlgList">${keys.map((k,i)=>{const g=pageGeom(k);const t=PAGES[k].px?`${PAGES[k].paper[0]}×${PAGES[k].paper[1]}px`:`仕上がり ${PAGES[k].trim[0]}×${PAGES[k].trim[1]}mm`;
     return`<label style="display:block;padding:5px 2px"><input type="radio" name="mgKey" value="${k}" ${i===1?'checked':''}> ${PAGES[k].label}<span style="color:#666;font-size:11px"> ${t}</span></label>`;}).join('')}</div>
   <label style="display:block;margin-top:8px"><input id="mgDlgPanel" type="checkbox" checked> 基本枠にコマを1つ作る（四コマは4つ）</label>
   <div style="color:#666;font-size:11px;margin:8px 0">いまの絵は消えます（Undoで戻せます）。裁ち落とし3mm・仕上がり枠・基本枠は、書き出しに出ないガイドです。</div>
   <div style="text-align:right"><button id="mgDlgCancel">やめる</button> <button id="mgDlgOk" style="font-weight:700">作る</button></div></div>`;
  document.body.appendChild(d);
  const close=()=>d.remove();
  $$('mgDlgCancel').onclick=close;d.addEventListener('pointerdown',e=>{if(e.target===d)close();});
  $$('mgDlgOk').onclick=()=>{const k=d.querySelector('input[name=mgKey]:checked').value,wp=$$('mgDlgPanel').checked;close();newPage(k,wp);};
}

// ==== 素材（ただの写し。localStorage）====
const MAT_KEY='bkMangaMaterials';
const loadMats=()=>{try{return JSON.parse(localStorage.getItem(MAT_KEY)||'[]');}catch(_){return[];}};
function saveMaterial(){
  const ps=state.selectedPaths.map(pathById).filter(p=>p&&p.type!=='image').map(p=>JSON.parse(JSON.stringify(p)));
  if(!ps.length)return;
  let l=1e9,t=1e9,r=-1e9,b=-1e9;state.selectedPaths.map(pathById).forEach(p=>{const q=bboxOfPath(p);l=Math.min(l,q.l);t=Math.min(t,q.t);r=Math.max(r,q.r);b=Math.max(b,q.b);});
  const mats=loadMats(),name='素材'+(mats.length+1);
  mats.push({name,w:r-l,h:b-t,l,t,paths:ps});
  try{localStorage.setItem(MAT_KEY,JSON.stringify(mats));}catch(e){toast('素材を保存できなかった（容量）');return;}
  renderMaterials();toast('素材「'+name+'」に登録した');}
function placeMaterial(i){
  const m=loadMats()[i];if(!m)return;
  const ab=(typeof artboardList==='function'?artboardList()[state.activeArtboard||0]:null)||{x:0,y:0,w:ART.w,h:ART.h};
  const dx=ab.x+ab.w/2-(m.l+m.w/2),dy=ab.y+ab.h/2-(m.t+m.h/2);
  pushUndo();const ids=[],map=new Map();
  m.paths.forEach(p=>{const q=JSON.parse(JSON.stringify(p));map.set(q.id,nextId);q.id=nextId++;q.layerId=state.activeLayer;
    const sh=(n)=>{n.x+=dx;n.y+=dy;if(n.inX!==undefined){n.inX+=dx;n.inY+=dy;n.outX+=dx;n.outY+=dy;}};
    (q.nodes||[]).forEach(sh);(q.subpaths||[]).forEach(s=>s.nodes.forEach(sh));
    if(q.type==='text'){q.x+=dx;q.y+=dy;q.cmds=undefined;}
    delete q.groupId;delete q.clipBy;delete q.clipMask;
    if(q.manga&&q.manga.kind==='balloon'){q.manga.cx+=dx;q.manga.cy+=dy;q.manga.tipx+=dx;q.manga.tipy+=dy;delete q.manga.textId;}
    state.paths.push(q);ids.push(q.id);});
  // 文字は形（cmds）を作り直す
  Promise.all(ids.map(async id=>{const q=pathById(id);if(q&&q.type==='text'){const fo=await ensureFont(q.fontKey||currentFontKey);q.cmds=textCmds(fo,q);}})).then(()=>{setSelection(ids);toast('素材を置いた');});
  setSelection(ids);}
function renderMaterials(){
  const box=$$('mgMatList');if(!box)return;box.replaceChildren();
  loadMats().forEach((m,i)=>{const b=document.createElement('button');b.textContent=m.name;b.title='クリックで紙の中央に置く。右クリックで消す';b.draggable=false;
    b.onclick=()=>placeMaterial(i);
    b.oncontextmenu=e=>{e.preventDefault();const a=loadMats();a.splice(i,1);localStorage.setItem(MAT_KEY,JSON.stringify(a));renderMaterials();};
    box.appendChild(b);});}

// ==== BK_CMD（AI から）====
function regCmds(){
  const reg=window.__bkReg;if(!reg)return false;
  const ref=o=>({ref:o.id,bbox:(()=>{const b=bboxOfPath(o);return{x:+b.l.toFixed(2),y:+b.t.toFixed(2),w:+(b.r-b.l).toFixed(2),h:+(b.b-b.t).toFixed(2)};})()});
  const target=v=>{const id=(typeof v==='string'&&v[0]==='$')?(state.paths.find(p=>p.name===v.slice(1))||{}).id:(v&&v.ref!==undefined?v.ref:+v);const p=pathById(id);if(!p)throw new Error('図形「'+v+'」が無い');return p;};
  reg({id:'manga.page',group:'manga',summary:'漫画の原稿用紙を作る（いまの絵は消える）。仕上がり枠・裁ち落とし(3mm)・基本枠は書き出しに出ないガイド。四コマは4つのコマも作る',
    params:{size:{type:'string',default:'B5',desc:'A4|B5|B4|4koma|web'},panel:{type:'boolean',default:true,desc:'基本枠にコマを作る'}},example:{size:'B5',panel:true},returns:'{w,h,trim,inner,panels}',
    run(p){const G=newPage(String(p.size||'B5'),p.panel!==false);return{w:+G.W.toFixed(2),h:+G.H.toFixed(2),trim:G.trim,inner:G.inner,panels:panels().map(q=>q.id)};}});
  reg({id:'manga.panel',group:'manga',summary:'コマ（線は黒・0.8mm・塗りなしの閉じた図形）を作る。座標を省くと基本枠いっぱい。width は mm。all:true で既存の全コマの線の太さを mm で変える',
    params:{x:{type:'number'},y:{type:'number'},w:{type:'number'},h:{type:'number'},name:{type:'string',desc:'省略=コマ1...'},width:{type:'number',desc:'線の太さ mm（既定0.8）'},all:{type:'boolean',desc:'true なら新規ではなく全コマの線の太さを変える'},clip:{type:'ref',desc:'指定した図形を、このコマの中に入れて切り抜く'}},
    example:{x:60,y:60,w:300,h:200},returns:'{ref,bbox}',
    run(p){
      if(p.all){const n=setPanelWidth(num(p.width,PANEL_MM));return{changed:n};}
      if(p.clip!==undefined&&p.name&&!p.x){const pn=state.paths.find(q=>q.name===p.name&&isPanel(q));if(!pn)throw new Error('コマ「'+p.name+'」が無い');const ids=(Array.isArray(p.clip)?p.clip:[p.clip]).map(v=>target(v).id);return clipIntoPanel(pn,ids);}
      const r=(p.x!==undefined)?{x:+p.x,y:+p.y,w:+p.w,h:+p.h}:(PAGE?PAGE.inner:{x:ART.w*.08,y:ART.h*.08,w:ART.w*.84,h:ART.h*.84});
      const o=makePanel([{x:r.x,y:r.y},{x:r.x+r.w,y:r.y},{x:r.x+r.w,y:r.y+r.h},{x:r.x,y:r.y+r.h}],p.name,p.width!==undefined?{width:+mm(num(p.width,PANEL_MM)).toFixed(3)}:null);
      setSelection([o.id]);const out=ref(o);
      if(p.clip!==undefined){const ids=(Array.isArray(p.clip)?p.clip:[p.clip]).map(v=>target(v).id);clipIntoPanel(o,ids);}
      return out;}});
  reg({id:'manga.split',group:'manga',summary:'コマを線でなぞって2つに分ける（枠線分割）。線は無限にのびる直線として扱い、コマ間隔のすき間をあける。斜めも可。panel を省くと線がまたぐコマ全部',
    params:{x1:{type:'number',required:true},y1:{type:'number',required:true},x2:{type:'number',required:true},y2:{type:'number',required:true},panel:{type:'ref',desc:'分けるコマ（省略=またぐ全部）'},gapH:{type:'number',default:5,desc:'横の間隔 mm'},gapV:{type:'number',default:2.5,desc:'縦の間隔 mm'}},
    example:{x1:0,y1:300,x2:600,y2:300},returns:'{panels:[ref...]}',
    run(p){const r=splitPanels({x1:+p.x1,y1:+p.y1,x2:+p.x2,y2:+p.y2},{gapH:p.gapH,gapV:p.gapV,only:p.panel!==undefined?[target(p.panel)]:null});
      if(!r.made.length)throw new Error('線がコマをまたいでいない');return{panels:[...new Set(r.made)].map(id=>({ref:id,name:pathById(id).name})),ref:r.made[0]};}});
  reg({id:'manga.balloon',group:'manga',summary:'フキダシを置く。style=ellipse|round|spiky|cloud|hand。しっぽ(tipx,tipy)は本体と合体して1つの形（cloud は小さな丸2つ）。text を付けると縦書きの文字を中に置き、文字に合わせて大きさを決める',
    params:{style:{type:'string',default:'ellipse'},cx:{type:'number'},cy:{type:'number'},rx:{type:'number',default:90},ry:{type:'number',default:70},tipx:{type:'number'},tipy:{type:'number'},text:{type:'string',desc:'セリフ（縦書き。\\nで次の行）'},size:{type:'number',default:26,desc:'文字の大きさ'},name:{type:'string'},tip:{type:'ref',desc:'既存のフキダシのしっぽの先を動かす（tipx,tipy と一緒に）'}},
    example:{style:'ellipse',cx:300,cy:200,text:'こんにちは',tipx:260,tipy:330},returns:'{ref,textRef,bbox}',
    async run(p){
      if(p.tip!==undefined){const b=target(p.tip);if(!isBalloon(b))throw new Error('フキダシではない');b.manga.tipx=+p.tipx;b.manga.tipy=+p.tipy;applyParts(b);setSelection([b.id]);return ref(b);}
      const {b,t}=await makeBalloon(p);setSelection([b.id]);return Object.assign(ref(b),t?{textRef:t.id}:{});}});
  reg({id:'manga.gutter',group:'manga',allowNoChange:true,summary:'コマの境目（すき間）を動かす。a・b を省くと境目の一覧を返す。a と b（向かい合うコマ）を指定すると、境目を b の方へ by(px) 動かす（マイナスで a の方へ）。両側のコマの辺が平行のまま動き、すき間は変わらない',
    params:{a:{type:'ref',desc:'境目の片側のコマ'},b:{type:'ref',desc:'もう片側のコマ'},by:{type:'number',desc:'b の方へ動かす量 px（1mm=2.835px）'}},
    example:{a:'$コマ1',b:'$コマ2',by:30},returns:'{gutters:[{index,a:[名前],b:[名前],angle,gap}]} か {moved,panels}',
    run(p){
      const gs=findGutters();
      if(p.a===undefined){return{gutters:gs.map((g,i)=>({index:i,a:g.loNames,b:g.hiNames,angle:+(Math.atan2(g.ty,g.tx)*180/Math.PI).toFixed(1),pos:+((g.clo+g.chi)/2).toFixed(2),gap:+((g.chi-g.clo)/MM).toFixed(2)}))};}
      const A=target(p.a),B=target(p.b);
      const g=gs.find(g=>{const lo=new Set([...g.lo].map(e=>e.p)),hi=new Set([...g.hi].map(e=>e.p));return(lo.has(A)&&hi.has(B))||(lo.has(B)&&hi.has(A));});
      if(!g)throw new Error('「'+(A.name||A.id)+'」と「'+(B.name||B.id)+'」の間に境目が無い（向かい合う平行な辺がない）');
      const aLo=[...g.lo].some(e=>e.p===A),dl=(aLo?1:-1)*num(p.by,0);
      if(!moveGutter(g,dl))throw new Error('そこまで動かすとコマがつぶれる');
      return{moved:+(dl/MM).toFixed(2),panels:g.panels.map(q=>ref(q))};}});
  reg({id:'manga.clip',group:'manga',allowNoChange:true,summary:'描いた絵をコマで切り抜く（はみ出た所を見えなくする）。auto で「描いた絵を自動で切り抜く」を切り替え、all:true で今ある絵を中心のあるコマに収める。release に図形を渡すと、その図形をコマから出す（はみ出させる）。panel と items で、指定の図形を指定のコマに入れる',
    params:{auto:{type:'boolean'},all:{type:'boolean'},release:{type:'ref',desc:'コマから出す図形（配列も可）'},panel:{type:'ref',desc:'入れる先のコマ'},items:{type:'ref',desc:'コマに入れる図形（配列も可）'}},
    example:{auto:true,all:true},returns:'{auto,clipped,released}',
    run(p){
      const out={};
      if(p.auto!==undefined){setAutoClip(!!p.auto);}
      out.auto=autoClip;
      if(p.release!==undefined||p.all||p.items!==undefined)pushUndo();
      if(p.release!==undefined)out.released=releaseFromPanel((Array.isArray(p.release)?p.release:[p.release]).map(v=>target(v).id));
      if(p.items!==undefined){const pn=target(p.panel);out.clipped=clipIntoPanel(pn,(Array.isArray(p.items)?p.items:[p.items]).map(v=>target(v).id),{noUndo:true}).count;}
      if(p.all)out.clipped=(out.clipped||0)+clipAllNow();
      render();return out;}});
  return true;}

// ---- 起動 ----
function boot(){buildPanel();installSplitDrag();regCmds();}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot);else boot();
window.__manga={newPage,splitPanels,makeBalloon,fitBalloon,panels,pageGeom,PAGES,balloonParts,clipIntoPanel,findGutters,moveGutter,releaseFromPanel,clipAllNow,setAutoClip,panelMask};
render();
})();
