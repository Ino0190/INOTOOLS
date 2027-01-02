// BezierKit 定規と線を直す道具（対称定規・パース定規・塗りつぶし・交点まで消す・オニオンスキン）。2026-12-19 から作る
// index.html の既存関数は書き換えず、render / finishDraft / regularNodes / beginPen を包んで使う。
(function(){
'use strict';
if(typeof state==='undefined'||typeof svg==='undefined'||typeof render!=='function')return;
const K=()=>state.view.w/1200;
const GAPS=[0,4,10,24],GAPN=['なし','小','中','大'];
const R=window.BK_RULERS={
  sym:{on:false,mode:'v',n:6,cx:ART.w/2,cy:ART.h/2},
  persp:{on:false,kind:2,hy:ART.h*.4,vps:null},
  gap:2,onion:false,drag:null,erDrag:null
};
function setPerspDefaults(){const W=ART.w,H=ART.h,hy=R.persp.hy,k=R.persp.kind;
  R.persp.vps=k===1?[{x:W/2,y:hy}]:k===2?[{x:W*.05,y:hy},{x:W*.95,y:hy}]:[{x:W*.05,y:hy},{x:W*.95,y:hy},{x:W/2,y:-H*.9}];}
setPerspDefaults();
const st=t=>{try{$('status').textContent=t;}catch(_){}};

// ===== 対称定規 =====
function symTransforms(){const s=R.sym,cx=s.cx,cy=s.cy;
  if(s.mode==='v')return[(x,y)=>[2*cx-x,y]];
  if(s.mode==='h')return[(x,y)=>[x,2*cy-y]];
  const n=Math.max(2,Math.min(12,s.n|0)),out=[];
  for(let k=1;k<n;k++){const a=2*Math.PI*k/n,c=Math.cos(a),sn=Math.sin(a);out.push((x,y)=>[cx+(x-cx)*c-(y-cy)*sn,cy+(x-cx)*sn+(y-cy)*c]);}
  return out;}
function mkCopy(o,tf){const c=JSON.parse(JSON.stringify(o));c.id=nextId++;delete c.shape;delete c.name;delete c.rptSrc;
  const parts=c.subpaths||[c];
  parts.forEach(pt=>(pt.nodes||[]).forEach(n=>{[['x','y'],['inX','inY'],['outX','outY']].forEach(([a,b])=>{if(n[a]==null)return;const r=tf(n[a],n[b]);n[a]=r[0];n[b]=r[1];});}));
  return c;}
function mirrorPaths(list){
  const live=list.filter(p=>p&&!isText(p)&&!isImage(p));if(!live.length)return[];
  const gid=Math.max(0,...state.paths.map(p=>p.groupId||0))+1,ids=[],tfs=symTransforms();
  live.forEach(o=>{o.groupId=gid;ids.push(o.id);tfs.forEach(tf=>{const c=mkCopy(o,tf);c.groupId=gid;state.paths.push(c);ids.push(c.id);});});
  return ids;}
const __finishDraft=finishDraft;
finishDraft=function(cancel){
  const before=new Set(state.paths.map(p=>p.id)),want=R.sym.on&&!cancel&&state.draft&&state.draft.nodes&&state.draft.nodes.length>1;
  const r=__finishDraft.apply(this,arguments);
  if(want){const made=state.paths.filter(p=>!before.has(p.id));if(made.length){const ids=mirrorPaths(made);setSelection(ids);st('対称定規: '+(ids.length-made.length)+'本の写しを作ってグループにした');}}
  return r;};

// ===== パース定規 =====
function perspSnap(a,b){
  const v={x:b.x-a.x,y:b.y-a.y},len=Math.hypot(v.x,v.y);if(len<1e-6)return b;
  const dirs=[];R.persp.vps.forEach(vp=>{const dx=vp.x-a.x,dy=vp.y-a.y,l=Math.hypot(dx,dy);if(l>1e-6)dirs.push({x:dx/l,y:dy/l});});
  dirs.push({x:0,y:1});if(R.persp.kind===1)dirs.push({x:1,y:0});
  let best=null,bs=-1;dirs.forEach(d=>{const dot=v.x*d.x+v.y*d.y,s=Math.abs(dot)/len;if(s>bs){bs=s;best={d,dot};}});
  return{x:a.x+best.d.x*best.dot,y:a.y+best.d.y*best.dot};}
R.perspSnap=perspSnap;
const __regularNodes=regularNodes;
regularNodes=function(tool,a,b,lock){if(R.persp.on&&tool==='line')b=perspSnap(a,b);return __regularNodes.call(this,tool,a,b,lock);};
const __beginPen=beginPen;
beginPen=function(e){
  if(R.persp.on&&state.draft&&state.draft.nodes.length){const last=state.draft.nodes[state.draft.nodes.length-1],orig=window.point;
    window.point=function(ev){return perspSnap(last,orig(ev));};
    try{return __beginPen.apply(this,arguments);}finally{window.point=orig;}}
  return __beginPen.apply(this,arguments);};

// ===== 見た目（render に重ねる） =====
function overlayRulers(){
  const k=K(),mk=(n,a)=>{a['pointer-events']='none';return overlay.appendChild(el(n,a));};
  if(R.sym.on){const s=R.sym,W=ART.w,H=ART.h,col='#d6336c',base={stroke:col,'stroke-width':1,'stroke-dasharray':'3 4','vector-effect':'non-scaling-stroke',fill:'none',opacity:.85};
    if(s.mode==='v')mk('line',Object.assign({x1:s.cx,y1:-H,x2:s.cx,y2:2*H},base));
    else if(s.mode==='h')mk('line',Object.assign({x1:-W,y1:s.cy,x2:2*W,y2:s.cy},base));
    else{const n=Math.max(2,Math.min(12,s.n|0));for(let i=0;i<n;i++){const a=Math.PI*i/n;mk('line',Object.assign({x1:s.cx-Math.cos(a)*3000,y1:s.cy-Math.sin(a)*3000,x2:s.cx+Math.cos(a)*3000,y2:s.cy+Math.sin(a)*3000},base,{opacity:.5}));}}
    mk('circle',{cx:s.cx,cy:s.cy,r:6*k,fill:'#fff',stroke:col,'stroke-width':1.5,'vector-effect':'non-scaling-stroke'});}
  if(R.persp.on){const col='#1473e6',P=R.persp,hy=P.hy;
    if(P.kind<3||true)mk('line',{x1:-ART.w,y1:hy,x2:2*ART.w,y2:hy,stroke:col,'stroke-width':1,'stroke-dasharray':'6 4','vector-effect':'non-scaling-stroke',opacity:.45});
    P.vps.forEach(vp=>{for(let i=0;i<24;i++){const a=Math.PI*2*i/24;mk('line',{x1:vp.x,y1:vp.y,x2:vp.x+Math.cos(a)*4000,y2:vp.y+Math.sin(a)*4000,stroke:col,'stroke-width':.6,'vector-effect':'non-scaling-stroke',opacity:.18});}
      mk('circle',{cx:vp.x,cy:vp.y,r:6*k,fill:'#fff',stroke:col,'stroke-width':1.5,'vector-effect':'non-scaling-stroke'});});}
  if(R.onion&&state.animation){const f=state.animation.currentFrame,vis=new Set(state.layers.filter(L=>L.visible).map(L=>L.id));
    [[f-1,'#e03131'],[f+1,'#1c7ed6']].forEach(([fr,col])=>{if(fr<0||fr>=state.animation.frameCount)return;
      state.paths.forEach(p=>{if(p.frameIndex!==fr||!vis.has(p.layerId)||isImage(p))return;
        mk('path',{d:pathData(p),fill:isText(p)?col:'none',stroke:col,'stroke-width':Math.max(1,p.width||1),opacity:.3,'stroke-linecap':'round','stroke-linejoin':'round'});});});}
}
const __render=render;
render=function(){const r=__render.apply(this,arguments);try{overlayRulers();}catch(e){console.error(e);}return r;};

// ===== 軸・消失点のドラッグ =====
function hitHandle(p){const t=10*K();
  if(R.sym.on&&Math.hypot(p.x-R.sym.cx,p.y-R.sym.cy)<=t)return{kind:'sym'};
  if(R.persp.on){for(let i=0;i<R.persp.vps.length;i++){const v=R.persp.vps[i];if(Math.hypot(p.x-v.x,p.y-v.y)<=t)return{kind:'vp',i};}}
  return null;}
svg.addEventListener('pointerdown',e=>{
  if(e.button!==0||state.space)return;
  const p=point(e),h=(R.sym.on||R.persp.on)?hitHandle(p):null;
  if(h){R.drag=h;try{svg.setPointerCapture(e.pointerId);}catch(_){}e.stopImmediatePropagation();e.preventDefault();return;}
  if(state.tool==='fill'){e.stopImmediatePropagation();e.preventDefault();try{fillAt(p.x,p.y,GAPS[R.gap]);}catch(err){st('塗りつぶし: '+(err.message||err));}return;}
  if(state.tool==='eraser'&&$('bkEraseInt')&&$('bkEraseInt').checked){
    R.erDrag={pts:[p]};try{svg.setPointerCapture(e.pointerId);}catch(_){}e.stopImmediatePropagation();e.preventDefault();return;}
},true);
svg.addEventListener('pointermove',e=>{
  if(R.drag){const p=point(e);
    if(R.drag.kind==='sym'){R.sym.cx=p.x;R.sym.cy=p.y;}
    else{const i=R.drag.i,P=R.persp;if(P.kind===3&&i===2){P.vps[2].x=p.x;P.vps[2].y=p.y;}else{P.hy=p.y;P.vps.forEach((v,j)=>{if(!(P.kind===3&&j===2))v.y=p.y;});P.vps[i].x=p.x;}}
    render();e.stopImmediatePropagation();return;}
  if(R.erDrag){const p=point(e),pts=R.erDrag.pts,l=pts[pts.length-1];if(Math.hypot(p.x-l.x,p.y-l.y)>=1.5*K())pts.push(p);
    render();overlay.appendChild(el('path',{d:'M '+pts.map(q=>q.x+' '+q.y).join(' L '),fill:'none',stroke:'rgba(198,40,40,.45)','stroke-width':3,'vector-effect':'non-scaling-stroke','pointer-events':'none'}));e.stopImmediatePropagation();}
},true);
svg.addEventListener('pointerup',e=>{
  if(R.drag){R.drag=null;e.stopImmediatePropagation();return;}
  if(R.erDrag){const d=R.erDrag;R.erDrag=null;e.stopImmediatePropagation();
    try{eraseToIntersection(d.pts);}catch(err){st('交点まで消す: '+(err.message||err));render();}}
},true);

// ===== 塗りつぶし =====
function barrierPaths(){return currentFramePathsInOrder().filter(p=>p&&!isText(p)&&!isImage(p)&&!p.bkFill&&p.stroke&&p.stroke!=='none'&&(p.nodes||p.subpaths));}
function strokeItem(p,extra){
  if(hasWidthPts(p)||(typeof hasCapFx==='function'&&hasCapFx(p))){const it=paperOfParts(widthOutlineParts(p));return extra>0&&window.PaperOffset?window.PaperOffset.offset(it,extra,{insert:false}):it;}
  return window.PaperOffset.offsetStroke(toPaperPath(p),(p.width||1)/2+extra,{cap:'round',join:'round',insert:false});}
function fillAt(x,y,gap,opts){
  opts=opts||{};
  if(!booleanScope||!window.PaperOffset)throw new Error('パス演算ライブラリを読み込めていない');
  const bars=barrierPaths();if(!bars.length)throw new Error('線がない');
  booleanScope.activate();booleanScope.project.clear();
  const P=booleanScope,pt=new P.Point(x,y);let acc=null;
  bars.forEach(p=>{try{const it=strokeItem(p,gap/2);acc=acc?acc.unite(it,{insert:false}):it;}catch(err){console.error(err);}});
  if(!acc)throw new Error('線を読めなかった');
  const bb=acc.bounds.unite(new P.Rectangle(0,0,ART.w,ART.h)).expand(60);
  const frame=new P.Path.Rectangle({rectangle:bb,insert:false});
  const region=frame.subtract(acc,{insert:false});
  const kids=region.children?Array.from(region.children):[region];
  const big=kids.reduce((a,c)=>Math.abs(c.area)>Math.abs(a.area)?c:a,kids[0]),ref=big.clockwise;
  const cont=kids.filter(c=>c.contains(pt));
  if(!cont.length)throw new Error('線の上です。線で囲まれた所をクリックして');
  const outer=cont.reduce((a,c)=>Math.abs(c.area)<Math.abs(a.area)?c:a);
  if(outer===big||outer.clockwise!==ref||Math.abs(outer.area)>Math.abs(frame.area)*.9)throw new Error('囲まれていない（すき間閉じを大きくするか、線を閉じて）');
  const ob=outer.bounds,holes=kids.filter(c=>c!==outer&&c.clockwise!==ref&&ob.contains(c.bounds)&&outer.contains(c.firstSegment.point));
  let item=outer.clone({insert:false});
  if(holes.length){item=new P.CompoundPath({insert:false,fillRule:'evenodd'});item.addChild(outer.clone({insert:false}));holes.forEach(h=>item.addChild(h.clone({insert:false})));}
  const grow=gap/2+.75;
  try{const g=window.PaperOffset.offset(item,grow,{insert:false});if(g&&Math.abs(g.area)>Math.abs(item.area)*.999)item=g;
      else{const g2=window.PaperOffset.offset(item,-grow,{insert:false});if(g2&&Math.abs(g2.area)>Math.abs(item.area))item=g2;}}catch(err){console.error(err);}
  const parts=fromPaperPath(item);if(!parts.length)throw new Error('領域を作れなかった');
  const st0=currentDrawStyle(true);if(opts.fill)st0.fill=opts.fill;else if(st0.fill==='none')st0.fill=fillInput.value;
  const low=bars[0]; // visiblePathsInOrder の先頭＝いちばん下の線
  const obj=newPath(parts[0].nodes,true);Object.assign(obj,st0,{stroke:'none',bkFill:true,layerId:low.layerId});delete obj.dash;delete obj.arrow;
  if(parts.length>1){obj.subpaths=parts;delete obj.nodes;obj.fillRule='evenodd';}else obj.closed=true;
  pushUndo();
  const idx=state.paths.indexOf(low);state.paths.splice(idx<0?0:idx,0,obj);
  render();st('塗りつぶした（すき間閉じ '+(GAPN[GAPS.indexOf(gap)]||gap+'px')+'）');
  return obj.id;}
R.fillAt=fillAt;

// ===== 交点まで消す =====
function eraseToIntersection(pts,only){
  if(!booleanScope)throw new Error('パス演算ライブラリを読み込めていない');
  booleanScope.activate();booleanScope.project.clear();
  const all=barrierPaths(),tol0=eraserWidth()/2,changes=[];
  const targets=all.filter(p=>!p.closed&&partsOf(p).length===1&&(!only||only.includes(p.id)));
  targets.forEach(t=>{
    const pp=toPaperPath(t),len=pp.length,tol=tol0+(t.width||1)/2;
    const offs=[];pts.forEach(q=>{const loc=pp.getNearestLocation(new booleanScope.Point(q.x,q.y));if(loc&&loc.distance<=tol)offs.push(loc.offset);});
    if(!offs.length)return;
    const cuts=[0,len];
    all.forEach(b=>{if(b===t)return;let pb;try{pb=toPaperPath(b);}catch(_){return;}
      pp.getIntersections(pb).forEach(l=>cuts.push(l.offset));});
    cuts.sort((a,b)=>a-b);const uc=[];cuts.forEach(c=>{if(!uc.length||c-uc[uc.length-1]>.5)uc.push(c);});
    if(uc.length<3)return;
    const del=new Set();offs.forEach(o=>{for(let i=0;i<uc.length-1;i++)if(o>=uc[i]-1e-6&&o<=uc[i+1]+1e-6){del.add(i);break;}});
    if(!del.size||del.size>=uc.length-1)return;
    const runs=[];let cur=null;for(let i=0;i<uc.length-1;i++){if(del.has(i)){cur=null;continue;}if(cur&&cur.e===uc[i])cur.e=uc[i+1];else{cur={s:uc[i],e:uc[i+1]};runs.push(cur);}}
    const pieces=runs.map(r=>{const c=pp.clone({insert:false});let tail=c;if(r.e<len-.01){c.splitAt(r.e);} // c は前半だけになる
      if(r.s>.01){tail=c.splitAt(r.s);}
      return fromPaperPath(tail)[0];}).filter(Boolean);
    changes.push({t,pieces});});
  if(!changes.length){st('消せる区間がない（交点のある線の上をなぞって）');render();return[];}
  pushUndo();const ids=[];
  changes.forEach(({t,pieces})=>{
    const i=state.paths.indexOf(t),news=pieces.map(pc=>{const c=JSON.parse(JSON.stringify(t));c.id=nextId++;c.nodes=pc.nodes;c.closed=false;delete c.subpaths;delete c.shape;delete c.widthPts;ids.push(c.id);return c;});
    state.paths.splice(i,1,...news);});
  setSelection([]);st('交点から交点までの区間を消した（'+changes.length+'本）');return ids;}
R.eraseToIntersection=eraseToIntersection;

// ===== 画面（ツール列と右パネル） =====
function addUI(){
  const grp=document.querySelector('#toolbar .tgroup[aria-label="直す"]')||document.querySelector('#toolbar .tgroup:last-of-type');
  if(grp&&!document.querySelector('[data-tool="fill"]')){const b=document.createElement('button');b.dataset.tool='fill';b.title='塗りつぶし (F)・線で囲まれた所をクリックすると、その形の塗りを線の下に作る。すき間閉じは右パネルの「定規」';b.setAttribute('aria-label','塗りつぶし');
    b.innerHTML='<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"><path d="M4 10 L10 4 L16 10 L10.5 15.5 Q9.5 16.5 8.5 15.5 Z"/><path d="M4 10 H16"/><path d="M16.5 12.5 C16.5 14 17.5 14.5 17.5 15.5 A1.2 1.2 0 0 1 15.2 15.5 C15.2 14.5 16.5 14 16.5 12.5 Z"/></svg>';
    b.addEventListener('click',()=>setTool('fill'));grp.appendChild(b);}
  const pane=document.querySelector('.ppane[data-ppane="draw"]');
  if(pane&&!$('bkRulerSec')){const s=document.createElement('section');s.id='bkRulerSec';
    s.innerHTML='<h2>定規</h2>'+
    '<div class="row"><button id="bkSymBtn" title="オンの間、鉛筆・ペン・図形で描いた線が、対称の位置にも写る（グループになる）。中心の丸をドラッグで軸の位置を動かす">対称定規</button>'+
    '<select id="bkSymMode" style="flex:1"><option value="v">左右</option><option value="h">上下</option><option value="rot">回転</option></select>'+
    '<label title="回転対称の分割数（2〜12）">分割 <input id="bkSymN" type="number" value="6" min="2" max="12" step="1" style="width:46px"></label></div>'+
    '<div class="row"><button id="bkPerBtn" title="オンの間、直線ツールとペンの線が、いちばん近い消失点へ向かう線か垂直（1点は水平も）に吸い付く。丸をドラッグで消失点を動かす">パース定規</button>'+
    '<select id="bkPerKind" style="flex:1"><option value="1">1点透視</option><option value="2" selected>2点透視</option><option value="3">3点透視</option></select>'+
    '<button id="bkPerReset" title="消失点を初期の位置に戻す">戻す</button></div>'+
    '<div class="row"><label title="塗りつぶし (F) で、線のすき間をどこまで閉じた線とみなすか">塗りつぶしのすき間閉じ <select id="bkGap"><option value="0">なし</option><option value="1">小</option><option value="2" selected>中</option><option value="3">大</option></select></label></div>'+
    '<div class="row"><label title="コマアニメで、前のコマを赤み・後のコマを青みで薄く重ねて見せる"><input id="bkOnion" type="checkbox">オニオンスキン（前=赤・後=青）</label></div>'+
    '<div class="hint">定規の軸・消失点は画面の見え方だけで、書き出しには出ない。</div>';
    pane.appendChild(s);
    const on=(id,ev,fn)=>$(id).addEventListener(ev,fn);
    on('bkSymBtn','click',()=>{R.sym.on=!R.sym.on;if(R.sym.on){R.sym.cx=ART.w/2;R.sym.cy=ART.h/2;}$('bkSymBtn').classList.toggle('active',R.sym.on);render();});
    on('bkSymMode','change',()=>{R.sym.mode=$('bkSymMode').value;render();});
    on('bkSymN','change',()=>{R.sym.n=Math.max(2,Math.min(12,+$('bkSymN').value||6));render();});
    on('bkPerBtn','click',()=>{R.persp.on=!R.persp.on;$('bkPerBtn').classList.toggle('active',R.persp.on);render();});
    on('bkPerKind','change',()=>{R.persp.kind=+$('bkPerKind').value;setPerspDefaults();render();});
    on('bkPerReset','click',()=>{R.persp.hy=ART.h*.4;setPerspDefaults();render();});
    on('bkGap','change',()=>{R.gap=+$('bkGap').value;});
    on('bkOnion','change',()=>{R.onion=$('bkOnion').checked;render();});}
  const ew=$('eraserW');if(ew&&!$('bkEraseInt')){const row=ew.closest('.row');const l=document.createElement('label');l.title='オンのとき、線をなぞると、その線のうちほかの線との交点から交点までの区間だけを消す（線のはみ出しを消す）。開いた線が対象';
    l.innerHTML='<input id="bkEraseInt" type="checkbox">交点まで消す';row.appendChild(l);}
}
addUI();
document.addEventListener('keydown',e=>{if(e.metaKey||e.ctrlKey||e.altKey||e.key.toLowerCase()!=='f')return;const t=e.target.tagName;if(t==='INPUT'||t==='SELECT'||t==='TEXTAREA')return;setTool('fill');});
const __setTool=setTool;
setTool=function(tool){const r=__setTool.apply(this,arguments);if(tool==='fill'){try{$('hint').textContent='線で囲まれた所をクリックすると、その形の塗りを線の下に作る。閉じていない線は右パネル「定規」のすき間閉じで';svg.setAttribute('class','shape');}catch(_){}}return r;};

// ===== AI 命令 =====
const reg=window.__bkReg;
if(reg){
  const gapOf=v=>{if(v===undefined||v===null)return GAPS[R.gap];if(typeof v==='number')return Math.max(0,v);const i=['none','small','medium','large','なし','小','中','大'].indexOf(String(v));if(i>=0)return GAPS[i%4];throw new Error('gap は none/small/medium/large か px の数');};
  reg({id:'paint.fill',group:'paint',summary:'線で囲まれた所を塗りつぶす（線の下に塗りの図形を作る）。すき間は gap で閉じる',params:{x:'クリックする点 x',y:'クリックする点 y',gap:'none|small|medium|large か px（省略=画面の設定）',fill:'#rrggbb（省略=今の塗りの色）'},example:{x:100,y:100,gap:'medium'},returns:'{ref}',
    run(p){if(p.x==null||p.y==null)throw new Error('「x」「y」が要る');const id=fillAt(+p.x,+p.y,gapOf(p.gap),{fill:p.fill});return{ref:id,refs:[id]};}});
  reg({id:'ruler.symmetry',group:'ruler',readonly:true,summary:'対称定規の設定。target（図形の id）か apply:true（選択中）を付けると、その図形の写しをすぐ作ってグループにする',params:{on:'true/false',mode:'v(左右)|h(上下)|rot(回転)',n:'回転の分割数 2〜12',cx:'軸の中心 x',cy:'軸の中心 y',target:'写す図形の id（配列可）',apply:'true で選択中を写す'},example:{on:true,mode:'rot',n:6,cx:400,cy:300},returns:'{on,mode,n,cx,cy,refs?}',
    run(p){const s=R.sym;if(p.mode!==undefined){if(!['v','h','rot'].includes(p.mode))throw new Error('mode は v / h / rot');s.mode=p.mode;}
      if(p.n!==undefined)s.n=Math.max(2,Math.min(12,+p.n|0));if(p.cx!==undefined)s.cx=+p.cx;if(p.cy!==undefined)s.cy=+p.cy;if(p.on!==undefined)s.on=!!p.on;
      try{$('bkSymBtn').classList.toggle('active',s.on);$('bkSymMode').value=s.mode;$('bkSymN').value=s.n;}catch(_){}
      let out={on:s.on,mode:s.mode,n:s.n,cx:s.cx,cy:s.cy};
      if(p.target!==undefined||p.apply){const ids=p.target!==undefined?[].concat(p.target).map(Number):state.selectedPaths.slice();const list=ids.map(pathById);if(list.some(x=>!x))throw new Error('図形が見つからない');
        pushUndo();const all=mirrorPaths(list);setSelection(all);out.refs=all;out.ref=all[0];}
      render();return out;}});
  reg({id:'ruler.perspective',group:'ruler',readonly:true,summary:'パース定規の設定（消失点へ吸い付く）。画面で直線・ペンを使うときに効く',params:{on:'true/false',kind:'1|2|3（透視の点の数）',hy:'地平線の y',vps:'消失点 [{x,y}...]'},example:{on:true,kind:2},returns:'{on,kind,hy,vps}',
    run(p){const P=R.persp;if(p.kind!==undefined){const k=+p.kind;if(![1,2,3].includes(k))throw new Error('kind は 1・2・3');P.kind=k;if(p.hy!==undefined)P.hy=+p.hy;setPerspDefaults();}else if(p.hy!==undefined){P.hy=+p.hy;P.vps.forEach((v,j)=>{if(!(P.kind===3&&j===2))v.y=P.hy;});}
      if(p.vps){if(!Array.isArray(p.vps)||p.vps.length!==P.vps.length)throw new Error('vps は '+P.vps.length+' 個');P.vps=p.vps.map(v=>({x:+v.x,y:+v.y}));}
      if(p.on!==undefined)P.on=!!p.on;
      try{$('bkPerBtn').classList.toggle('active',P.on);$('bkPerKind').value=P.kind;}catch(_){}
      render();return{on:P.on,kind:P.kind,hy:P.hy,vps:P.vps.map(v=>({x:v.x,y:v.y}))};}});
  reg({id:'erase.toIntersection',group:'erase',summary:'開いた線のうち、点 (x,y) がある区間だけを、前後の交点（または端）まで消す。points で何か所か指定可',params:{x:'線上の点 x',y:'線上の点 y',points:'[{x,y}...]',target:'対象の図形 id（省略=近い線すべて）',width:'当たり幅（省略=消しゴム幅）'},example:{x:120,y:100},returns:'{refs}',
    run(p){const pts=p.points?p.points.map(q=>({x:+q.x,y:+q.y})):[{x:+p.x,y:+p.y}];if(pts.some(q=>!isFinite(q.x)||!isFinite(q.y)))throw new Error('x,y が要る');
      const only=p.target!==undefined?[].concat(p.target).map(Number):undefined;const ids=eraseToIntersection(pts,only);if(!ids.length)throw new Error('消せる区間がない');return{ref:ids[0],refs:ids};}});
}
render();
})();
