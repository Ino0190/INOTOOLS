// BezierKit 線の描き方「定規」と「手描き」（2026-12-19）
// path.hand={lv:1|2|3, seed, over:bool} があると、描くとき・書き出すときだけ線を手で引いたように揺らす（元の点はそのまま＝あとで定規の線に戻せる）
// 手で引いた線の特徴: ゆるい弓なり（全体が少したわむ）・長い波のゆらぎ・角の位置の小さなずれ・書き始めと書き終わりのはみ出し（開いた線）
(function(){
'use strict';
// 4＝まっすぐな手描き: 線は曲げず、ほんの少しの弓なり・端のはみ出し・筆圧の強弱だけで手で引いた感じを出す（定規を使わずに迷わず引いた線）
const LV={4:{bow:.0018,wob:0,len:200,jit:.45,over:4},1:{bow:.006,wob:.7,len:110,jit:.8,over:2.5},2:{bow:.011,wob:1.4,len:95,jit:1.6,over:5},3:{bow:.018,wob:2.4,len:80,jit:2.8,over:8}};
function hasHand(p){return !!(p&&p.hand&&p.hand.lv>0&&!isText(p)&&!isImage(p)&&!p.clipMask);}
const bez=(a,b,t)=>{const u=1-t;return[u*u*u*a.x+3*u*u*t*a.outX+3*u*t*t*b.inX+t*t*t*b.x,u*u*u*a.y+3*u*u*t*a.outY+3*u*t*t*b.inY+t*t*t*b.y];};
const isCurve=(a,b)=>Math.hypot(a.outX-a.x,a.outY-a.y)>.01||Math.hypot(b.inX-b.x,b.inY-b.y)>.01;
// 1つのパーツを揺らす。区間ごとに点を取り、法線方向へずらす。もとの角（ハンドルの無い点）は角のまま残す
function handPart(part,P,rnd){
 const ns=part.nodes,m=ns.length;if(m<2)return part;const closed=part.closed,segN=closed?m:m-1;
 const jit=ns.map(()=>[(rnd()*2-1)*P.jit,(rnd()*2-1)*P.jit]); // 点ごとの小さなずれ（隣の区間と共有＝つながったまま）
 const pts=[];// [x,y,corner]
 for(let i=0;i<segN;i++){const a=ns[i],b=ns[(i+1)%m],ja=jit[i],jb=jit[(i+1)%m];
  let L=0,prev=[a.x,a.y];const S=16;for(let k=1;k<=S;k++){const q=bez(a,b,k/S);L+=Math.hypot(q[0]-prev[0],q[1]-prev[1]);prev=q;}
  const n=Math.max(2,Math.ceil(L/14)),bow=(rnd()*2-1)*P.bow*L,ph=rnd()*Math.PI*2,ph2=rnd()*Math.PI*2,w=P.wob*(L<40?L/40:1),f=Math.max(.5,L/P.len);
  const cornerA=Math.hypot(a.outX-a.x,a.outY-a.y)<.01&&Math.hypot(a.inX-a.x,a.inY-a.y)<.01;
  for(let k=(i===0?0:1);k<=n;k++){const t=k/n;if(k===n&&closed&&i===segN-1)break;
   const q=bez(a,b,t),q2=bez(a,b,Math.min(1,t+.01)),q1=bez(a,b,Math.max(0,t-.01));let tx=q2[0]-q1[0],ty=q2[1]-q1[1];const tl=Math.hypot(tx,ty)||1;tx/=tl;ty/=tl;
   const env=Math.sin(Math.PI*t); // 区間の両端では揺れを0に（角の位置は点のずれだけで決まる）
   const off=bow*env+w*env*(Math.sin(Math.PI*2*f*t+ph)*.7+Math.sin(Math.PI*2*f*1.9*t+ph2)*.3);
   const jx=ja[0]*(1-t)+jb[0]*t,jy=ja[1]*(1-t)+jb[1]*t;
   const isCorner=(k===0&&cornerA)||(k===n&&Math.hypot(b.inX-b.x,b.inY-b.y)<.01&&Math.hypot(b.outX-b.x,b.outY-b.y)<.01);
   pts.push([q[0]-ty*off+jx,q[1]+tx*off+jy,isCorner,!isCurve(a,b)]);}}
 // はみ出し: 開いた線の書き始めと書き終わりを、線の向きに少しのばす
 if(!closed&&P.overOn&&pts.length>2){const ext=(i0,i1,s)=>{const p0=pts[i0],p1=pts[i1];let dx=p0[0]-p1[0],dy=p0[1]-p1[1];const l=Math.hypot(dx,dy)||1;p0[0]+=dx/l*P.over*s;p0[1]+=dy/l*P.over*s;};
  ext(0,1,.6+rnd()*.6);ext(pts.length-1,pts.length-2,.6+rnd()*.6);}
 // 点をなめらかにつなぐ（Catmull-Rom）。角の点はハンドルなし
 const N=pts.length,nodes=pts.map((p,i)=>{if(p[2])return node(p[0],p[1]);
  const pr=pts[closed?(i-1+N)%N:Math.max(0,i-1)],nx=pts[closed?(i+1)%N:Math.min(N-1,i+1)],dx=(nx[0]-pr[0])/6,dy=(nx[1]-pr[1])/6;
  return{x:p[0],y:p[1],inX:p[0]-dx,inY:p[1]-dy,outX:p[0]+dx,outY:p[1]+dy};});
 return Object.assign({},part,{nodes,closed});}
function handParts(path,parts){const h=path.hand,P=Object.assign({},LV[h.lv]||LV[2]),rnd=seededRnd(((h.seed!=null?h.seed:path.id)*2654435761+11)>>>0);P.overOn=h.over!==false;
 return parts.map(pt=>handPart(pt,P,rnd));}
// 描く・当たり・書き出しが使う形（fxParts）に、うねり・パンク膨張のあとで手描きの揺れを足す
const __fxPartsBeforeHand=fxParts;
fxParts=function(path){const parts=__fxPartsBeforeHand(path);return hasHand(path)?handParts(path,parts):parts;};
// 筆圧の強弱（h.weight）: 書き始めを少し太く、途中はわずかにむら、書き終わりを抜く。線の形を塗りの形にして描く（線幅ツールと同じ仕組み）
// 線幅ツールの幅ポイント（widthPts）を自分で持っている線には付けない
function hasWeight(p){return hasHand(p)&&p.hand.weight!==false&&p.stroke&&p.stroke!=='none'&&!(p.widthPts&&p.widthPts.length)&&!(p.arrow&&p.arrow!=='none');} // 矢じりは線の見た目でしか描けないので、矢印の線には付けない
function weightPts(p){const rnd=seededRnd(((p.hand.seed!=null?p.hand.seed:p.id)*40503+5)>>>0),w=p.width||1,out=[];
 partsOf(p).forEach((pt,pi)=>{if(pt.closed){for(let k=0;k<=8;k++)out.push({part:pi,u:k/8,w:w*(.9+rnd()*.2)});return;}
  out.push({part:pi,u:0,w:w*.75},{part:pi,u:.05,w:w*1.15},{part:pi,u:.3,w:w*(.97+rnd()*.08)},{part:pi,u:.6,w:w*(.92+rnd()*.08)},{part:pi,u:.88,w:w*.86},{part:pi,u:1,w:w*.45});});
 return out;}
const __capBeforeHand=hasCapFx;
hasCapFx=function(p){return __capBeforeHand(p)||hasWeight(p);};
const __woBeforeHand=widthOutlineParts;
widthOutlineParts=function(path){return hasWeight(path)?__woBeforeHand(Object.assign({},path,{widthPts:weightPts(path)})):__woBeforeHand(path);};
// PPTX確認の表: 手描きの線は「形に焼いて図形」
const __resolveBeforeHand=resolvePrimitives;
resolvePrimitives=function(path,opt){const r=__resolveBeforeHand(path,opt);if(hasHand(path)&&r&&r.kind==='shape'){r.kind='baked';(r.notes=r.notes||[]).push('手描きの線');}return r;};
// これから描く図形にも付ける
const __styleBeforeHand=currentDrawStyle;
currentDrawStyle=function(closed){const st=__styleBeforeHand(closed);const lv=+($('handLv')&&$('handLv').value)||0;if(lv>0)st.hand={lv,seed:(Math.random()*1e9)>>>0,over:$('handOver')?$('handOver').checked:true,weight:$('handWeight')?$('handWeight').checked:true};return st;};
// ---- 欄（塗り・線・効果の「うねり」の上） ----
function buildPanel(){const anchor=$('zigParamRow');if(!anchor||$('handRow'))return;
 const row=document.createElement('div');row.className='row g3';row.id='handRow';
 row.innerHTML='<label style="grid-column:span 2" title="定規＝まっすぐな線。手描き＝手で引いたような、少しゆれた線（元の形はそのまま。いつでも定規に戻せる）">線の引き方 <select id="handLv" style="flex:1"><option value="0">定規</option><option value="4">手描き まっすぐ</option><option value="1">手描き 弱</option><option value="2">手描き 中</option><option value="3">手描き 強</option></select></label>'+
  '<button id="handReroll" title="手描きのゆれ方を変える（同じ強さのまま別の引き方に）">引き直す</button>';
 const row2=document.createElement('div');row2.className='row';row2.id='handRow2';
 row2.className='row g2';row2.innerHTML='<label title="開いた線の書き始めと書き終わりを少しはみ出させる（手で引いた線らしくなる）"><input id="handOver" type="checkbox" checked>端をはみ出す</label><label title="書き始めを少し太く、書き終わりを抜く。PowerPointでは塗りの図形になる（線の太さの欄では直せない）"><input id="handWeight" type="checkbox" checked>筆圧の強弱</label>';
 const zigRow=anchor.previousElementSibling&&anchor.previousElementSibling.querySelector&&anchor.previousElementSibling.querySelector('#zigKind')?anchor.previousElementSibling:anchor;
 zigRow.parentNode.insertBefore(row,zigRow);zigRow.parentNode.insertBefore(row2,zigRow);
 $('handLv').addEventListener('change',()=>applyHand({lv:+$('handLv').value}));
 $('handOver').addEventListener('change',()=>applyHand({over:$('handOver').checked}));
 $('handWeight').addEventListener('change',()=>applyHand({weight:$('handWeight').checked}));
 $('handReroll').addEventListener('click',()=>applyHand({seed:(Math.random()*1e9)>>>0},true));}
function targets(){return state.selectedPaths.map(pathById).filter(p=>p&&!isText(p)&&!isImage(p)&&!p.clipMask);}
function applyHand(ch,needHand){const ts=targets();if(!ts.length){setStatus(+$('handLv').value>0?'これから描く線を手描きにする':'これから描く線は定規の線');return;}
 pushUndo();let n=0;ts.forEach(p=>{const cur=p.hand||{lv:+$('handLv').value||0,seed:(Math.random()*1e9)>>>0,over:$('handOver').checked,weight:$('handWeight').checked};
  if(needHand&&!p.hand)return;const h=Object.assign({},cur,ch);if(h.lv>0){p.hand=h;n++;}else delete p.hand;});
 render();setStatus(ch.lv===0?`${ts.length}本を定規の線に戻した`:`${n}本を手描きの線にした`);}
function syncPanel(){const p=pathById(state.selectedPath);if(!p||!$('handLv'))return;if(document.activeElement===$('handLv'))return;
 $('handLv').value=String(p.hand?p.hand.lv:0);$('handOver').checked=p.hand?p.hand.over!==false:true;$('handWeight').checked=p.hand?p.hand.weight!==false:true;}
const __renderBeforeHand=render;
render=function(){__renderBeforeHand.apply(this,arguments);try{buildPanel();syncPanel();}catch(e){console.error(e);}};
buildPanel();
// ---- AI から（BK_CMD） ----
if(window.__bkReg){const pick=t=>{const one=v=>typeof v==='string'&&v[0]==='$'?(state.paths.find(p=>p.name===v.slice(1))||{}).id:+v;
  return t==null?state.selectedPaths.slice():(Array.isArray(t)?t:[t]).map(one).filter(id=>pathById(id));};
 window.__bkReg({id:'style.hand',group:'style',summary:'線の引き方を「定規」か「手描き」にする（手描きは手で引いたように少しゆれる。元の形はそのまま）',
  params:{target:{type:'ref',desc:'図形（省略=選択中）。配列可'},level:{type:'number',default:2,desc:'0=定規 4=まっすぐな手描き 1=弱 2=中 3=強'},overshoot:{type:'boolean',default:true,desc:'線の端を少しはみ出させる'},weight:{type:'boolean',default:true,desc:'筆圧の強弱（書き始めを太く、終わりを抜く）'},seed:{type:'number',desc:'ゆれ方の種（同じ値なら同じ形）'}},
  example:{target:'$矢印',level:2},returns:'{refs}',
  run(p){const ids=pick(p.target);if(!ids.length)throw new Error('対象が無い');const lv=p.level==null?2:+p.level;
   ids.forEach(id=>{const q=pathById(id);if(lv>0)q.hand={lv,seed:p.seed!=null?+p.seed:((q.hand&&q.hand.seed)||((Math.random()*1e9)>>>0)),over:p.overshoot!==false,weight:p.weight!==false};else delete q.hand;});render();return{refs:ids};}});}
window.__bkHand={hasHand,handParts,hasWeight};
})();
