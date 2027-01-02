// ==== ピクトグラムの人の関節（2026-12-19）====
// 腕・脚は「肩（腰）・ひじ（ひざ）・手（足）」の3点の線。関節をつまみで動かすと、肩（腰）は止めたまま、長さを変えずに回す。
//   ひじ（ひざ）をドラッグ … 肩を軸に、腕全体を回す（手もいっしょに回る）
//   手（足）をドラッグ    … 肩を止めたまま、ひじが自動で曲がって付いてくる（曲がる向きは今のまま）
//   ⌥＋手（足）           … ひじは動かさず、手首から先（前腕・すね）だけを回す
//   Shift               … 15°ずつ
//   胸（青い四角）をドラッグ … 腰を軸に上半身（胴・頭・腕・手に持った物・スカートの腰）を傾ける
//   頭（青い丸）をドラッグ   … 首（胴の上の端）を軸に頭を傾ける
// ポーズ: 胴・頭・手足の骨の向き（度）を保存して、ほかの人にあてる（大きさ・向き・位置が違っても、その人の長さのまま）。
//   右パネルの「ピクトグラムのポーズ」、命令 pict.pose.get / pict.pose.set / pict.pose.save / pict.pose.list
//   保存したポーズはファイル（.json）に書き出し・読み込みできる（命令 pict.pose.export / pict.pose.import）
// 向き替え: 前向き ⇄ 横向き（右・左）。肩と腰の付け根の位置・重なりの順・すき間の有無・手足の名前を入れ替え、骨の向きはそのまま（命令 pict.turn）
// 手前の手足のまわりの白いすき間（別の図形）は、描くたびに手足の形を写す＝いっしょに動く。
// データ: 手足 path.pictLimb={kind:'arm'|'leg'}、すき間 path.pictGapOf=手足のid、人の部品すべて path.pictFig='人の名前'。
// examples/ai-drawn/pictogram.py の Pict.draw() が、描いた最後に命令 pict.rig で付ける。
(function(){
'use strict';
if(typeof state==='undefined'||typeof render!=='function')return;
const NS='http://www.w3.org/2000/svg';
const isLimb=p=>!!(p&&p.pictLimb&&p.nodes&&p.nodes.length===3);
const straightAt=(n,x,y)=>{n.x=x;n.y=y;n.inX=x;n.inY=y;n.outX=x;n.outY=y;};
const SNAP=Math.PI/12;

// ---- すき間を手足に合わせる（描くたび）----
function syncGaps(){
  state.paths.forEach(g=>{if(g.pictGapOf==null)return;const L=pathById(g.pictGapOf);if(!L||!L.nodes||!g.nodes)return; // 手足のすき間・アウトラインの胴の線
    const s=JSON.stringify(L.nodes);if(JSON.stringify(g.nodes)!==s)g.nodes=JSON.parse(s);});}

// ---- 関節の計算 ----
const ang=(a,b)=>Math.atan2(b.y-a.y,b.x-a.x);
const dist=(a,b)=>Math.hypot(b.x-a.x,b.y-a.y);
const rot=(p,c,da)=>{const x=p.x-c.x,y=p.y-c.y,cs=Math.cos(da),sn=Math.sin(da);return{x:c.x+x*cs-y*sn,y:c.y+x*sn+y*cs};};
const snapA=(a,on)=>on?Math.round(a/SNAP)*SNAP:a;
// 肩 s を軸に、ひじを角度 a へ（手もいっしょに回す）
function swing(L0,a){const[s,e,h]=L0;const da=a-ang(s,e),L1=dist(s,e);return[s,{x:s.x+L1*Math.cos(a),y:s.y+L1*Math.sin(a)},rot(h,s,da)];}
// 手を t へ。長さはそのまま、曲がる向き bend（+1/−1）も今のまま（2本の骨の逆運動学）
function reach(L0,t,bend){
  const[s,e,h]=L0,L1=dist(s,e),L2=dist(e,h);
  let d=dist(s,t);const dmin=Math.abs(L1-L2)+.01,dmax=L1+L2-.01;d=Math.max(dmin,Math.min(dmax,d));
  const b=ang(s,t),A=Math.acos(Math.max(-1,Math.min(1,(L1*L1+d*d-L2*L2)/(2*L1*d))));
  const th=-bend*A,el={x:s.x+L1*Math.cos(b+th),y:s.y+L1*Math.sin(b+th)};
  return[s,el,{x:s.x+d*Math.cos(b),y:s.y+d*Math.sin(b)}];}
// ひじを止めて、手首から先だけを角度 a へ
function wrist(L0,a){const[s,e,h]=L0,L2=dist(e,h);return[s,e,{x:e.x+L2*Math.cos(a),y:e.y+L2*Math.sin(a)}];}
function bendOf(L0){const[s,e,h]=L0;const c=(e.x-s.x)*(h.y-s.y)-(e.y-s.y)*(h.x-s.x);return c>0?1:(c<0?-1:1);}
const rotNode=(n,c,da)=>{[['x','y'],['inX','inY'],['outX','outY']].forEach(([a,b])=>{if(n[a]==null)return;const q=rot({x:n[a],y:n[b]},c,da);n[a]=+q.x.toFixed(2);n[b]=+q.y.toFixed(2);});};
const partNodes=p=>p.subpaths?p.subpaths.flatMap(sp=>sp.nodes):(p.nodes||[]);
const figParts=fig=>state.paths.filter(p=>p.pictFig===fig);
const torsoOf=fig=>state.paths.find(p=>p.pictFig===fig&&p.pictTorso);
const headOf=fig=>state.paths.find(p=>p.pictFig===fig&&p.pictHead);
const centerOf=p=>{const ns=partNodes(p);let x=0,y=0;ns.forEach(n=>{x+=n.x;y+=n.y;});return{x:x/ns.length,y:y/ns.length};};
const hipOf=fig=>{const t=torsoOf(fig);return t?{x:t.nodes[t.nodes.length-1].x,y:t.nodes[t.nodes.length-1].y}:null;};
const neckOf=fig=>{const t=torsoOf(fig);return t?{x:t.nodes[0].x,y:t.nodes[0].y}:null;};
// 腰を軸に上半身を da まわす（胴の上の端・頭・腕・手に持った物・スカートの腰の点）
function tiltUpper(fig,da){const hip=hipOf(fig);if(!hip)return;
  figParts(fig).forEach(p=>{
    if(p.pictTorso){rotNode(p.nodes[0],hip,da);return;}
    if(p.pictHead||p.pictHeadPart||p.pictUpper||(p.pictLimb&&p.pictLimb.kind==='arm')){partNodes(p).forEach(n=>rotNode(n,hip,da));return;}
    if(p.pictSkirt){partNodes(p).forEach(n=>{if(n.y<hip.y-1)rotNode(n,hip,da);});}});}
// 首を軸に頭を da まわす
function tiltHead(fig,da){const nk=neckOf(fig),h=headOf(fig);if(!nk||!h)return;figParts(fig).filter(p=>p.pictHead||p.pictHeadPart).forEach(p=>partNodes(p).forEach(n=>rotNode(n,nk,da)));}
// 動かす前の形を覚えて、動かすたびに元から計算する（少しずつずれない）
const keepNodes=fig=>new Map(figParts(fig).map(p=>[p.id,JSON.stringify(p.subpaths||p.nodes)]));
function putBack(m){m.forEach((v,id)=>{const p=pathById(id);if(!p)return;if(p.subpaths)p.subpaths=JSON.parse(v);else p.nodes=JSON.parse(v);});}
function setLimb(p,pts){pts.forEach((q,i)=>straightAt(p.nodes[i],+q.x.toFixed(2),+q.y.toFixed(2)));}
const ptsOf=p=>p.nodes.map(n=>({x:n.x,y:n.y}));

// ---- つまみ ----
let drag=null;
function figsSelected(){const s=new Set();state.selectedPaths.forEach(id=>{const p=pathById(id);if(p&&p.pictFig)s.add(p.pictFig);});return s;}
function drawHandles(){
  if(typeof overlay==='undefined'||(state.tool!=='select'&&state.tool!=='direct')||state.draft)return;
  const figs=figsSelected();if(!figs.size&&!drag)return;
  const k=state.view.w/1200;
  figs.forEach(fig=>{const t=torsoOf(fig),h=headOf(fig);if(!t)return;const nk=neckOf(fig),hip=hipOf(fig);
    const mk=(tag,at)=>{const c=document.createElementNS(NS,tag);Object.entries(at).forEach(([a,v])=>c.setAttribute(a,v));overlay.appendChild(c);return c;};
    mk('circle',{cx:hip.x,cy:hip.y,r:4.5*k,fill:'none',stroke:'#868e96','stroke-width':1.6*k,'pointer-events':'none','data-pict-axis':'hip'});
    const sq=mk('rect',{x:nk.x-6*k,y:nk.y-6*k,width:12*k,height:12*k,fill:'#1971c2',stroke:'#fff','stroke-width':1.6*k,style:'cursor:grab;pointer-events:all','data-pict-joint':'torso','data-pict-fig':fig});
    sq.addEventListener('pointerdown',ev=>startTilt(ev,fig,'torso'));
    if(h){const c=centerOf(h);const hc=mk('circle',{cx:c.x,cy:c.y,r:6*k,fill:'#1971c2',stroke:'#fff','stroke-width':1.6*k,style:'cursor:grab;pointer-events:all','data-pict-joint':'head','data-pict-fig':fig});
      hc.addEventListener('pointerdown',ev=>startTilt(ev,fig,'head'));}});
  state.paths.filter(p=>isLimb(p)&&(figs.has(p.pictFig)||(drag&&drag.id===p.id))).forEach(p=>{
    const[s,e,h]=p.nodes;
    const mk=(tag,at)=>{const c=document.createElementNS(NS,tag);Object.entries(at).forEach(([a,v])=>c.setAttribute(a,v));overlay.appendChild(c);return c;};
    // 肩（腰）は止まっている軸＝灰色の小さな輪
    mk('circle',{cx:s.x,cy:s.y,r:4.5*k,fill:'none',stroke:'#868e96','stroke-width':1.6*k,'pointer-events':'none','data-pict-axis':p.id});
    mk('line',{x1:s.x,y1:s.y,x2:e.x,y2:e.y,stroke:'#e8590c','stroke-width':1.2*k,'stroke-dasharray':`${3*k} ${3*k}`,'pointer-events':'none'});
    mk('line',{x1:e.x,y1:e.y,x2:h.x,y2:h.y,stroke:'#e8590c','stroke-width':1.2*k,'stroke-dasharray':`${3*k} ${3*k}`,'pointer-events':'none'});
    const joint=(n,role)=>{const c=mk('circle',{cx:n.x,cy:n.y,r:6*k,fill:role==='end'?'#e8590c':'#fff',stroke:'#e8590c','stroke-width':2*k,
        style:'cursor:grab;pointer-events:all','data-pict-joint':role,'data-pict-limb':p.id});
      c.addEventListener('pointerdown',ev=>startDrag(ev,p,role));};
    joint(e,'mid');joint(h,'end');});}
function startDrag(ev,p,role){
  if(ev.button!==0)return;ev.stopPropagation();ev.preventDefault();
  pushUndo();
  const L0=ptsOf(p);drag={id:p.id,role,L0,bend:bendOf(L0)};
  const names=p.pictLimb.kind==='leg'?['ひざ','足','腰']:['ひじ','手','肩'];
  const mv=m=>{const t=point(m);let pts;
    if(role==='mid'){pts=swing(L0,snapA(ang(L0[0],t),m.shiftKey));}
    else if(m.altKey){pts=wrist(L0,snapA(ang(L0[1],t),m.shiftKey));}
    else{let tt=t;if(m.shiftKey){const a=snapA(ang(L0[0],t),true),d=dist(L0[0],t);tt={x:L0[0].x+d*Math.cos(a),y:L0[0].y+d*Math.sin(a)};}pts=reach(L0,tt,drag.bend);}
    setLimb(p,pts);render();
    const deg=a=>Math.round(a*180/Math.PI);
    setStatus(`${names[role==='mid'?0:1]}を動かしています（${names[2]}は止めたまま・長さはそのまま。上の骨 ${deg(ang(pts[0],pts[1]))}°・下の骨 ${deg(ang(pts[1],pts[2]))}°）`);};
  const up=()=>{window.removeEventListener('pointermove',mv,true);window.removeEventListener('pointerup',up,true);
    const moved=JSON.stringify(ptsOf(p))!==JSON.stringify(L0);drag=null;
    if(!moved){undoStack.pop();if(typeof updateUndo==='function')updateUndo();}
    render();if(moved)setStatus('関節を動かした（Undoで戻せる）');};
  window.addEventListener('pointermove',mv,true);window.addEventListener('pointerup',up,true);}

function startTilt(ev,fig,what){
  if(ev.button!==0)return;ev.stopPropagation();ev.preventDefault();
  pushUndo();
  const kept=keepNodes(fig),piv=what==='torso'?hipOf(fig):neckOf(fig),from=what==='torso'?neckOf(fig):centerOf(headOf(fig)),a0=ang(piv,from);
  drag={fig};
  const mv=m=>{const t=point(m);putBack(kept);let da=ang(piv,t)-a0;
    if(m.shiftKey){const a=Math.round((a0+da)/SNAP)*SNAP;da=a-a0;}
    if(what==='torso')tiltUpper(fig,da);else tiltHead(fig,da);render();
    setStatus(`${what==='torso'?'体':'首'}を傾けています（${what==='torso'?'腰':'首の付け根'}を軸に ${Math.round(da*180/Math.PI)}°）`);};
  const up=()=>{window.removeEventListener('pointermove',mv,true);window.removeEventListener('pointerup',up,true);
    const moved=[...kept].some(([id,v])=>{const p=pathById(id);return p&&JSON.stringify(p.subpaths||p.nodes)!==v;});drag=null;
    if(!moved){undoStack.pop();if(typeof updateUndo==='function')updateUndo();}
    render();if(moved)setStatus((what==='torso'?'体':'首')+'を傾けた（Undoで戻せる）');};
  window.addEventListener('pointermove',mv,true);window.addEventListener('pointerup',up,true);}

// ---- ポーズ（骨の向き）を読む・あてる ----
// 向きは「右向き・反転なし」にそろえて持つ（反転した人は左右を写し返す）。手足の名前は、前から見た形と横から見た形で読み替える
const FRONT2SIDE={'左腕':'奥の腕','右腕':'手前の腕','左脚':'奥の脚','右脚':'手前の脚'},SIDE2FRONT=Object.fromEntries(Object.entries(FRONT2SIDE).map(([a,b])=>[b,a]));
const deg=a=>{let d=a*180/Math.PI;d=((d+180)%360+360)%360-180;if(d===-180)d=180;return +d.toFixed(1);},rad=d=>d*Math.PI/180; // 度は −180〜180 にそろえる
const mir=a=>Math.PI-a;
const infoOf=fig=>{const t=torsoOf(fig);return(t&&t.pictInfo)||{flip:false,view:'side'};};
function getPose(fig){const t=torsoOf(fig);if(!t)throw new Error('関節の付いた人ではない: '+fig);const inf=infoOf(fig),F=a=>inf.flip?mir(a):a;
  const out={v:1,view:inf.view,torso:deg(F(ang(hipOf(fig),neckOf(fig)))),limbs:{}};const h=headOf(fig);if(h)out.head=deg(F(ang(neckOf(fig),centerOf(h))));
  figParts(fig).filter(isLimb).forEach(p=>{const[s0,e,hh]=p.nodes;out.limbs[p.pictLimb.role||p.name]=[deg(F(ang(s0,e))),deg(F(ang(e,hh)))];});
  return out;}
// 足のいちばん下（床の高さ）。ポーズをあてた後に、同じ高さへ人ごと上下させる（宙に浮かない・床にめり込まない）
const footY=fig=>{let y=-1e9;figParts(fig).filter(p=>isLimb(p)&&p.pictLimb.kind==='leg').forEach(p=>{y=Math.max(y,p.nodes[2].y);});return y>-1e9?y:null;};
function shiftFig(fig,dy){if(!dy)return;figParts(fig).forEach(p=>partNodes(p).forEach(n=>{n.y=+(n.y+dy).toFixed(2);if(n.inY!=null)n.inY=+(n.inY+dy).toFixed(2);if(n.outY!=null)n.outY=+(n.outY+dy).toFixed(2);}));}
function setPose(fig,pose,opt){const t=torsoOf(fig);if(!t)throw new Error('関節の付いた人ではない: '+fig);const inf=infoOf(fig),W=d=>inf.flip?mir(rad(d)):rad(d);
  const fy0=footY(fig);
  if(pose.torso!=null)tiltUpper(fig,W(pose.torso)-ang(hipOf(fig),neckOf(fig)));
  const h=headOf(fig);if(h&&pose.head!=null)tiltHead(fig,W(pose.head)-ang(neckOf(fig),centerOf(h)));
  let n=0;figParts(fig).filter(isLimb).forEach(p=>{const role=p.pictLimb.role||'';const v=(pose.limbs||{})[role]||(pose.limbs||{})[FRONT2SIDE[role]]||(pose.limbs||{})[SIDE2FRONT[role]];if(!v)return;
    let pts=ptsOf(p);pts=swing(pts,W(v[0]));pts=wrist(pts,W(v[1]));setLimb(p,pts);n++;});
  // 小物の椅子・机などは動かない。足が床から離れたら人を上下させる（keepFloor:false でやめる）
  const fy1=footY(fig);if(!(opt&&opt.keepFloor===false)&&fy0!=null&&fy1!=null&&Math.abs(fy1-fy0)>.01){const hasSeat=figParts(fig).some(p=>p.pictFig===fig&&!p.pictLimb&&!p.pictTorso&&!p.pictHead&&!p.pictUpper&&!p.pictSkirt&&p.pictGapOf==null&&/小物/.test(p.name||''));if(!hasSeat)shiftFig(fig,fy0-fy1);}
  return n;}
// 保存したポーズ（このブラウザ）と、標準のポーズ（bk-pict-poses.js）
const POSE_KEY='bkPictPoses';
const savedPoses=()=>{try{return JSON.parse(localStorage.getItem(POSE_KEY)||'{}');}catch(_){return{};}};
const stdPoses=()=>window.BK_PICT_POSES||{};
function poseByName(nm){const sv=savedPoses();if(sv[nm])return sv[nm].pose;const st=stdPoses();if(st[nm])return st[nm].pose;throw new Error('ポーズ「'+nm+'」が無い');}
function savePose(nm,pose){const sv=savedPoses();sv[nm]={pose,at:Date.now()};localStorage.setItem(POSE_KEY,JSON.stringify(sv));renderPosePanel();}


// ---- 向き替え（前向き ⇄ 横向き）----
// 付け根の位置（その人の座標。首・腰から、横＝体の右向き、下＝体の下向き。大きさ s をかける）
const ROOT={front:{'左腕':[-25,4],'右腕':[25,4],'左脚':[-9,6],'右脚':[9,6]},side:{'奥の腕':[0,6],'手前の腕':[0,6],'奥の脚':[-2,4],'手前の脚':[-2,4]}};
const HEADX={front:0,side:4};
const F2S_R={'左腕':'奥の腕','右腕':'手前の腕','左脚':'奥の脚','右脚':'手前の脚'};
function frame(fig){const nk=neckOf(fig),hip=hipOf(fig),len=dist(nk,hip)||1,ux=(nk.x-hip.x)/len,uy=(nk.y-hip.y)/len;
  return{nk,hip,s:len/66,r:{x:-uy,y:ux},d:{x:-ux,y:-uy}};}
const at=(F,base,lx,ly)=>({x:base.x+(F.r.x*lx+F.d.x*ly)*F.s,y:base.y+(F.r.y*lx+F.d.y*ly)*F.s});
function moveLimbRoot(p,to){const s0=p.nodes[0],dx=to.x-s0.x,dy=to.y-s0.y;p.nodes.forEach(n=>straightAt(n,+(n.x+dx).toFixed(2),+(n.y+dy).toFixed(2)));}
const shiftPart=(p,dx,dy)=>partNodes(p).forEach(n=>{n.x+=dx;n.y+=dy;if(n.inX!=null){n.inX+=dx;n.inY+=dy;n.outX+=dx;n.outY+=dy;}});
function placeHead(fig,view){const h=headOf(fig);if(!h)return;const F=frame(fig),inf=infoOf(fig),c=centerOf(h),u=inf.unit||F.s;
  const hx=(inf.headx&&inf.headx[view]!=null)?inf.headx[view]:HEADX[view];
  const lat=(c.x-F.nk.x)*F.r.x+(c.y-F.nk.y)*F.r.y,want=hx*u,dx=F.r.x*(want-lat),dy=F.r.y*(want-lat);
  figParts(fig).filter(p=>p.pictHead||p.pictHeadPart).forEach(p=>shiftPart(p,dx,dy));
  placeEyes(fig,view);}
// 目とほおの位置: 前向きは頭の左右、横向きは前寄り。頭の半径をもとに置き直す
function placeEyes(fig,view){const h=headOf(fig);if(!h)return;const F=frame(fig),c=centerOf(h),xs=partNodes(h).map(n=>n.x),ys=partNodes(h).map(n=>n.y),r=Math.max((Math.max(...xs)-Math.min(...xs))/2,(Math.max(...ys)-Math.min(...ys))/2);
  const U=view==='front'?{eyeL:-.32,eyeR:.32,cheekL:-.55,cheekR:.55}:{eyeL:.12,eyeR:.52,cheekL:0,cheekR:.62},V={eyeL:-.02,eyeR:-.02,cheekL:.36,cheekR:.36}; // pictogram.py の FACE と同じ値
  figParts(fig).filter(p=>p.pictHeadPart).forEach(p=>{const ux=U[p.pictHeadPart.role];if(ux==null)return;const e=centerOf(p);
    const vy=V[p.pictHeadPart.role]||0,t={x:c.x+(F.r.x*ux+F.d.x*vy)*r,y:c.y+(F.r.y*ux+F.d.y*vy)*r};shiftPart(p,t.x-e.x,t.y-e.y);});}
// 左右を写し返す（腰の縦の線で）。横向きの右⇄左
function mirrorFig(fig){const hx=hipOf(fig).x;figParts(fig).forEach(p=>partNodes(p).forEach(n=>{n.x=+(2*hx-n.x).toFixed(2);if(n.inX!=null){n.inX=+(2*hx-n.inX).toFixed(2);n.outX=+(2*hx-n.outX).toFixed(2);}}));
  const t=torsoOf(fig);t.pictInfo=Object.assign({},infoOf(fig),{flip:!infoOf(fig).flip});}
function setRoots(fig,view){const F=frame(fig),inf=infoOf(fig),R=(inf.roots&&inf.roots[view])||ROOT[view];if(inf.unit)F.s=inf.unit;
  figParts(fig).filter(isLimb).forEach(p=>{const o=R[p.pictLimb.role];if(!o)return;moveLimbRoot(p,at(F,p.pictLimb.kind==='leg'?F.hip:F.nk,o[0],o[1]));});}
function renameRoles(fig,map){figParts(fig).filter(isLimb).forEach(p=>{const nr=map[p.pictLimb.role];if(!nr)return;p.pictLimb.role=nr;p.name=fig+nr;});}
// すき間: 前向き＝4本とも（女の人の脚は除く）、横向き＝手前の2本だけ。無ければ作り、要らなければ消す
function refreshGaps(fig){const inf=infoOf(fig),woman=figParts(fig).some(p=>p.pictSkirt),t=torsoOf(fig);
  const ol=inf.outline; // アウトラインの版は、どの手足にも縁の線（すき間と同じ仕組み）を付ける
  figParts(fig).filter(isLimb).forEach(L=>{const want=ol?true:!(woman&&L.pictLimb.kind==='leg')&&(inf.view==='front'||/^手前/.test(L.pictLimb.role));
    const g=state.paths.find(q=>q.pictGapOf===L.id&&!q.pictHalo);
    if(want&&!g){const n={id:nextId++,nodes:JSON.parse(JSON.stringify(L.nodes)),closed:false,fill:'none',stroke:ol?ol.color:(inf.bg||'#ffffff'),width:+(L.width+2*(ol?ol.t:(inf.gap!=null?inf.gap:3.5))).toFixed(2),
        cap:L.cap||'round',join:L.join||'round',layerId:L.layerId,pictGapOf:L.id,pictFig:fig,name:fig+L.pictLimb.role+'のすき間'};if(L.groupId!=null)n.groupId=L.groupId;
      state.paths.splice(state.paths.indexOf(L),0,n);}
    else if(!want&&g){state.paths.splice(state.paths.indexOf(g),1);}
    else if(g)g.name=fig+L.pictLimb.role+'のすき間';});}
// 重なりの順を向きに合わせる（人の部品が入っていた場所に、新しい順で入れ直す。小物は直前の部品のあとに付いていく）
function reorder(fig){const inf=infoOf(fig),woman=figParts(fig).some(p=>p.pictSkirt);
  const R=inf.view==='front'
    ?(woman?{'左脚':10,'右脚':12,torso:20,skirt:22,'左腕':40,'右腕':42,head:60}:{torso:20,skirt:22,'左脚':30,'右脚':32,'左腕':40,'右腕':42,head:60})
    :(woman?{'奥の腕':10,'奥の脚':12,'手前の脚':14,torso:20,skirt:22,'手前の腕':40,head:60}:{'奥の腕':10,'奥の脚':12,torso:20,skirt:22,'手前の脚':30,'手前の腕':40,head:60});
  const parts=state.paths.filter(p=>p.pictFig===fig),slots=parts.map(p=>state.paths.indexOf(p));
  let last=0;const rank=new Map();
  const base=p=>p.pictTorso?R.torso:p.pictSkirt?R.skirt:p.pictHead?R.head:isLimb(p)?R[p.pictLimb.role]:null;
  parts.forEach((p,i)=>{if(p.pictGapOf!=null)return;const b=base(p);if(b!=null){rank.set(p,b);last=b;}else rank.set(p,last+1+i*1e-4);});
  const merge=inf.outline&&inf.outline.merge;
  const woman2=figParts(fig).some(q=>q.pictSkirt),sepLimb=L=>!(woman2&&L.pictLimb.kind==='leg')&&(inf.view==='front'||/^手前/.test(L.pictLimb.role)); // 塗りの版ですき間がある手足＝別の形
  parts.forEach((p,i)=>{if(p.pictHalo){rank.set(p,4+i*1e-4);return;}if(p.pictHeadPart&&p.pictHeadPart.role==='halo'){rank.set(p,4.5);return;}if(p.pictGapOf!=null){const L=pathById(p.pictGapOf);rank.set(p,merge&&!(isLimb(L)&&sepLimb(L))?5+i*1e-4:(rank.get(L)||0)-.5);}else if(merge&&p.pictHeadPart&&p.pictHeadPart.role==='ring')rank.set(p,5.5);}); // まとめる部分の縁は人の中より下、別の形の手足の縁はその手足のすぐ下
  const sorted=parts.slice().sort((a,b)=>rank.get(a)-rank.get(b));slots.forEach((ix,i)=>{state.paths[ix]=sorted[i];});}
function turnFig(fig,view){
  if(!torsoOf(fig))throw new Error('関節の付いた人ではない: '+fig);
  if(!['front','right','left'].includes(view))throw new Error('向きは front・right・left');
  const inf=infoOf(fig);let cur=inf.view==='front'?'front':(inf.flip?'left':'right');if(cur===view)return false;
  if(cur==='left'){mirrorFig(fig);cur='right';}
  if(view==='front'){renameRoles(fig,Object.fromEntries(Object.entries(F2S_R).map(([a,b])=>[b,a])));torsoOf(fig).pictInfo=Object.assign({},infoOf(fig),{view:'front',flip:false});setRoots(fig,'front');placeHead(fig,'front');}
  else{if(cur==='front'){renameRoles(fig,F2S_R);torsoOf(fig).pictInfo=Object.assign({},infoOf(fig),{view:'side',flip:false});setRoots(fig,'side');placeHead(fig,'side');}
    if(view==='left')mirrorFig(fig);}
  refreshGaps(fig);reorder(fig);return true;}
function turnSelected(view){const figs=[...figsSelected()];if(!figs.length){setStatus('向きを変える人を選んでください');return;}
  pushUndo();let n=0;figs.forEach(f=>{if(turnFig(f,view))n++;});if(!n){undoStack.pop();if(typeof updateUndo==='function')updateUndo();}
  render();setStatus(n?n+'人の向きを'+({front:'前',right:'右',left:'左'})[view]+'にした（腕や脚の角度はそのまま。Undoで戻せる）':'もうその向き');}

// ---- ポーズのファイル ----
const POSE_FILE_KIND='bezierkit-pict-poses';
function exportPoses(){return JSON.stringify({kind:POSE_FILE_KIND,v:1,poses:savedPoses()},null,1);}
function importPoses(text,replace){let d;try{d=typeof text==='string'?JSON.parse(text):text;}catch(_){throw new Error('JSON として読めない');}
  if(!d||d.kind!==POSE_FILE_KIND||!d.poses||typeof d.poses!=='object')throw new Error('BezierKit のポーズのファイルではない');
  const ok={};Object.entries(d.poses).forEach(([nm,v])=>{const pose=v&&v.pose;if(!pose||typeof pose!=='object'||!pose.limbs||typeof pose.limbs!=='object')return;
    const lim={};Object.entries(pose.limbs).forEach(([k,a])=>{if(Array.isArray(a)&&a.length===2&&a.every(x=>Number.isFinite(+x)))lim[String(k).slice(0,20)]=[+a[0],+a[1]];});
    ok[String(nm).slice(0,40)]={pose:{v:1,view:pose.view==='front'?'front':'side',torso:Number.isFinite(+pose.torso)?+pose.torso:-90,head:pose.head!=null&&Number.isFinite(+pose.head)?+pose.head:undefined,limbs:lim},at:+v.at||Date.now()};});
  const sv=replace?{}:savedPoses();Object.assign(sv,ok);localStorage.setItem(POSE_KEY,JSON.stringify(sv));renderPosePanel();return Object.keys(ok).length;}
function downloadText(name,text){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([text],{type:'application/json'}));a.download=name;document.body.appendChild(a);a.click();setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove();},1000);}

// ---- 右パネル ----
function buildPosePanel(){
  const pane=document.querySelector('#panel .ppane[data-ppane="draw"]');if(!pane||document.getElementById('pictSec'))return;
  const sec=document.createElement('section');sec.id='pictSec';
  sec.innerHTML=`<h2>ピクトグラムのポーズ</h2>
  <div class="row"><select id="pictStd" style="flex:1" title="標準のポーズ（pictogram.py の動き）"></select><button id="pictStdApply" title="選んだ人に、このポーズをあてる（大きさ・向きはその人のまま）">あてる</button></div>
  <div class="row"><input id="pictName" type="text" placeholder="ポーズの名前" style="flex:1;min-width:0"><button id="pictSave" title="選んだ人の今のポーズ（胴・頭・手足の向き）を保存する。このブラウザに残る">保存</button></div>
  <div id="pictSaved" class="row" style="flex-wrap:wrap;gap:4px"></div>
  <div class="row"><button id="pictExport" title="保存したポーズを全部、ファイル（.json）に書き出す。ほかのパソコンやブラウザで読み込める">書き出す</button>
  <button id="pictImport" title="書き出したポーズのファイルを読み込む。同じ名前のポーズは読み込んだ方にする">読み込む</button><input id="pictImportFile" type="file" accept=".json,application/json" style="display:none"></div>
  <div class="row"><span style="font-size:12px;color:#666">向き</span><button id="pictTurnFront" title="選んだ人を前向きにする（腕や脚の角度はそのまま）">前</button><button id="pictTurnRight" title="選んだ人を右向き（横向き）にする">右</button><button id="pictTurnLeft" title="選んだ人を左向き（横向き）にする">左</button></div>`;
  pane.appendChild(sec);
  document.getElementById('pictStdApply').onclick=()=>applyToSelected(document.getElementById('pictStd').value);
  document.getElementById('pictSave').onclick=()=>{const figs=[...figsSelected()];if(figs.length!==1){setStatus('ポーズを保存する人を1人選んでください');return;}
    const nm=(document.getElementById('pictName').value||'').trim()||('ポーズ'+(Object.keys(savedPoses()).length+1));
    savePose(nm,getPose(figs[0]));setStatus('ポーズ「'+nm+'」を保存した');};
  document.getElementById('pictExport').onclick=()=>{const n=Object.keys(savedPoses()).length;if(!n){setStatus('書き出すポーズがありません（先に保存）');return;}
    downloadText('bezierkit-poses.json',exportPoses());setStatus('ポーズ '+n+'個をファイルに書き出した');};
  const fi=document.getElementById('pictImportFile');
  document.getElementById('pictImport').onclick=()=>fi.click();
  fi.onchange=async()=>{const f=fi.files&&fi.files[0];if(!f)return;try{const n=importPoses(await f.text(),false);setStatus('ポーズ '+n+'個を読み込んだ');}catch(e){setStatus(e.message);}fi.value='';};
  document.getElementById('pictTurnFront').onclick=()=>turnSelected('front');
  document.getElementById('pictTurnRight').onclick=()=>turnSelected('right');
  document.getElementById('pictTurnLeft').onclick=()=>turnSelected('left');
  renderPosePanel();}
function renderPosePanel(){
  const sel=document.getElementById('pictStd');if(sel){const st=stdPoses();sel.replaceChildren(...Object.keys(st).map(k=>{const o=document.createElement('option');o.value=k;o.textContent=st[k].label||k;return o;}));}
  const box=document.getElementById('pictSaved');if(!box)return;box.replaceChildren();
  Object.keys(savedPoses()).forEach(nm=>{const b=document.createElement('button');b.textContent=nm;b.title='クリックで選んだ人にあてる。右クリックで消す';b.setAttribute('data-pict-pose',nm);
    b.onclick=()=>applyToSelected(nm);
    b.oncontextmenu=e=>{e.preventDefault();const sv=savedPoses();delete sv[nm];localStorage.setItem(POSE_KEY,JSON.stringify(sv));renderPosePanel();};
    box.appendChild(b);});}
function applyToSelected(nm){const figs=[...figsSelected()];if(!figs.length){setStatus('ポーズをあてる人を選んでください');return;}
  try{const pose=poseByName(nm);pushUndo();figs.forEach(f=>setPose(f,pose));render();setStatus(figs.length+'人にポーズ「'+nm+'」をあてた（Undoで戻せる）');}catch(e){setStatus(e.message);}}

const __render=render;
render=function(){try{syncGaps();}catch(e){console.error('bk-pict',e);}const r=__render.apply(this,arguments);try{drawHandles();}catch(e){console.error('bk-pict',e);}return r;};

// ---- 命令（AI から）----
function regCmds(){
  const reg=window.__bkReg;if(!reg)return false;
  const P=v=>{if(v&&typeof v==='object'&&v.ref!==undefined)v=v.ref;let p=null;
    if(typeof v==='string'&&v[0]==='$'){const nm=v.slice(1);for(let i=state.paths.length-1;i>=0;i--)if(state.paths[i].name===nm){p=state.paths[i];break;}}
    else p=pathById(+v);if(!p)throw new Error('図形「'+v+'」が無い');return p;};
  reg({id:'pict.rig',group:'pict',summary:'ピクトグラムの人に関節を付ける（pictogram.py が描いた最後に呼ぶ）。limbs の手足は3点の線（肩・ひじ・手）。gap はその手足のまわりのすき間の線で、手足を動かすと付いてくる',
    params:{figure:{type:'string',required:true,desc:'人の名前'},limbs:{type:'array',required:true,desc:'[{limb:ref, gap:ref|null, kind:"arm"|"leg", role:"手前の腕"など}]'},parts:{type:'array',desc:'人の部品すべて（ref の配列）'},
      torso:{type:'ref',desc:'胴（2点の線。上の端＝首、下の端＝腰）'},head:{type:'ref'},skirt:{type:'ref'},upper:{type:'array',desc:'手に持つ小物（体を傾けるといっしょに回る）'},flip:{type:'boolean',desc:'左右を反転した人'},view:{type:'string',desc:'front|side'},bg:{type:'color',desc:'すき間の色（人の後ろの色）'},gap:{type:'number',desc:'すき間の幅（片側 px）'},eyes:{type:'array',desc:'[{ref, role:"eyeL"|"eyeR"}] 頭といっしょに動く目'},roots:{type:'object',desc:'向き替えの手足の付け根 {front:{左腕:[x,y]…},side:{…}}（かわいいバージョン）'},headx:{type:'object'},unit:{type:'number',desc:'その人の大きさ s'},rings:{type:'array',desc:'[{ref, of}] アウトラインの版の、胴などの縁の線（of の形を写す）'},halos:{type:'array',desc:'[{ref, of}] 椅子・車いすとの境目の、背景の色のすき間'},outline:{type:'object',desc:'{color, t} アウトラインの版'}},
    example:{figure:'話す人',limbs:[{limb:'$話す人手前の腕',gap:'$話す人手前の腕のすき間',kind:'arm'}],parts:['$話す人胴']},returns:'{limbs}',
    run(p){const fig=String(p.figure);let n=0;
      (p.parts||[]).forEach(v=>{P(v).pictFig=fig;});
      if(p.torso){const t=P(p.torso);t.pictTorso=true;t.pictInfo={flip:!!p.flip,view:p.view==='front'?'front':'side',bg:/^#[0-9a-f]{6}$/i.test(String(p.bg||''))?p.bg:'#ffffff',gap:p.gap!=null?+p.gap:3.5};
        if(p.roots&&typeof p.roots==='object')t.pictInfo.roots=p.roots;if(p.headx&&typeof p.headx==='object')t.pictInfo.headx=p.headx;if(p.unit!=null)t.pictInfo.unit=+p.unit;if(p.outline&&typeof p.outline==='object')t.pictInfo.outline={color:/^#[0-9a-f]{6}$/i.test(String(p.outline.color||''))?p.outline.color:'#162a42',t:+p.outline.t||3,merge:!!p.outline.merge};}
      if(p.head)P(p.head).pictHead=true;
      if(p.skirt)P(p.skirt).pictSkirt=true;
      (p.upper||[]).forEach(v=>{P(v).pictUpper=true;});
      (p.rings||[]).forEach(o=>{const r=P(o.ref),of=P(o.of);r.pictGapOf=of.id;r.pictFig=fig;});
      (p.halos||[]).forEach(o=>{const r=P(o.ref),of=P(o.of);r.pictGapOf=of.id;r.pictHalo=true;r.pictFig=fig;}); // 椅子・車いすとの境目のすき間（人の部品より全部下）
      (p.eyes||[]).forEach(o=>{const e=P(o.ref);e.pictHeadPart={role:['eyeL','eyeR','cheekL','cheekR','ring','halo'].includes(o.role)?o.role:'eyeL'};});
      if((p.eyes||[]).length&&p.torso)P(p.torso).pictInfo.eyes=true;
      (p.limbs||[]).forEach(o=>{const L=P(o.limb);if(!L.nodes||L.nodes.length!==3)throw new Error('手足は3点の線にする: '+o.limb);
        L.pictLimb={kind:o.kind==='leg'?'leg':'arm',role:o.role||''};L.pictFig=fig;
        if(o.gap){const g=P(o.gap);g.pictGapOf=L.id;g.pictFig=fig;}n++;});
      render();return{limbs:n};}});
  reg({id:'pict.limb',group:'pict',summary:'ピクトグラムの手足を、関節を守ったまま動かす。hand:{x,y} で手（足）をそこへ（ひじは自動で曲がる）。upper・lower で骨の向き（度。0=右・90=下）を決める。肩（腰）と長さは変わらない',
    params:{target:{type:'ref',required:true,desc:'手足の線'},hand:{type:'object',desc:'{x,y} 手（足）を置く所'},upper:{type:'number',desc:'上の骨（肩→ひじ）の向き 度'},lower:{type:'number',desc:'下の骨（ひじ→手）の向き 度'}},
    example:{target:'$話す人手前の腕',upper:-60,lower:-100},returns:'{nodes}',
    run(p){const L=P(p.target);if(!isLimb(L))throw new Error('関節の付いた手足ではない（pict.rig を先に）');
      let pts=ptsOf(L);const r=Math.PI/180;
      if(p.hand)pts=reach(pts,{x:+p.hand.x,y:+p.hand.y},bendOf(pts));
      if(p.upper!=null)pts=swing(pts,+p.upper*r);
      if(p.lower!=null)pts=wrist(pts,+p.lower*r);
      setLimb(L,pts);render();return{nodes:pts.map(q=>[+q.x.toFixed(1),+q.y.toFixed(1)])};}});
  const figName=v=>{const p=P(v);if(!p.pictFig)throw new Error('ピクトグラムの人ではない: '+v);return p.pictFig;};
  reg({id:'pict.tilt',group:'pict',summary:'ピクトグラムの人の体（腰を軸に上半身）か首（首の付け根を軸に頭）を傾ける。body・neck は度（＋で時計回り）。今の向きからの差',
    params:{target:{type:'ref',required:true,desc:'その人の部品どれでも'},body:{type:'number'},neck:{type:'number'}},example:{target:'$話す人頭',body:15,neck:-10},returns:'{pose}',
    run(p){const fig=figName(p.target),inf=infoOf(fig),s=inf.flip?-1:1;if(p.body)tiltUpper(fig,s*rad(+p.body));if(p.neck)tiltHead(fig,s*rad(+p.neck));render();return{pose:getPose(fig)};}});
  reg({id:'pict.pose.get',group:'pict',readonly:true,summary:'ピクトグラムの人の今のポーズ（胴・頭・手足の骨の向き 度。右向きにそろえた値）を読む',params:{target:{type:'ref',required:true}},example:{target:'$話す人頭'},returns:'{pose}',
    run(p){return{pose:getPose(figName(p.target))};}});
  reg({id:'pict.pose.set',group:'pict',summary:'ピクトグラムの人にポーズをあてる。pose（pict.pose.get の形）か name（保存したポーズ・標準のポーズ walk・run など）。大きさ・向き・位置はその人のまま。足の高さ（床）もそのまま（keepFloor:false で上下させない）。椅子などの小物を持つ人は上下させない',
    params:{target:{type:'ref',required:true,desc:'その人の部品どれでも（配列なら全員）'},pose:{type:'object'},name:{type:'string'},keepFloor:{type:'boolean',default:true}},example:{target:'$話す人頭',name:'wave'},returns:'{limbs}',
    run(p){const pose=p.pose||poseByName(String(p.name||''));let n=0;(Array.isArray(p.target)?p.target:[p.target]).forEach(v=>{n+=setPose(figName(v),pose,{keepFloor:p.keepFloor!==false});});render();return{limbs:n};}});
  reg({id:'pict.pose.save',group:'pict',summary:'ピクトグラムの人の今のポーズを名前を付けて保存する（このブラウザに残る。右パネルにも出る）',params:{target:{type:'ref',required:true},name:{type:'string',required:true}},example:{target:'$話す人頭',name:'説明する'},returns:'{name,pose}',
    allowNoChange:true,run(p){const pose=getPose(figName(p.target));savePose(String(p.name),pose);return{name:String(p.name),pose};}});
  reg({id:'pict.pose.list',group:'pict',readonly:true,summary:'使えるポーズの名前（保存したものと標準のもの）',params:{},example:{},returns:'{saved,standard}',
    run(){return{saved:Object.keys(savedPoses()),standard:Object.entries(stdPoses()).map(([k,v])=>({name:k,label:v.label}))};}});
  reg({id:'pict.turn',group:'pict',summary:'ピクトグラムの人の向きを変える（front=前向き・right=右向き・left=左向き）。肩と腰の付け根・重なりの順・すき間・手足の名前（左腕⇄奥の腕 など）を入れ替え、腕や脚の角度はそのまま',
    params:{target:{type:'ref',required:true,desc:'その人の部品どれでも（配列なら全員）'},view:{type:'string',required:true,desc:'front|right|left'}},example:{target:'$話す人頭',view:'front'},returns:'{turned}',
    run(p){let n=0;(Array.isArray(p.target)?p.target:[p.target]).forEach(v=>{if(turnFig(figName(v),String(p.view)))n++;});render();return{turned:n};}});
  reg({id:'pict.pose.export',group:'pict',readonly:true,summary:'保存したポーズを全部、ファイルの形（JSON の文字）で返す。pict.pose.import で読み込める',params:{},example:{},returns:'{json,count}',
    run(){return{json:exportPoses(),count:Object.keys(savedPoses()).length};}});
  reg({id:'pict.pose.import',group:'pict',allowNoChange:true,summary:'書き出したポーズ（JSON の文字）を読み込む。replace:true で今の保存を消してから読む',params:{json:{type:'string',required:true},replace:{type:'boolean',default:false}},example:{json:'{"kind":"bezierkit-pict-poses","v":1,"poses":{}}'},returns:'{count}',
    run(p){return{count:importPoses(String(p.json),!!p.replace)};}});
  return true;}
function boot(){regCmds();buildPosePanel();}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot);else boot();
window.__pict={swing,reach,wrist,bendOf,syncGaps,getPose,setPose,tiltUpper,tiltHead,savedPoses,renderPosePanel,turnFig,exportPoses,importPoses};
})();
