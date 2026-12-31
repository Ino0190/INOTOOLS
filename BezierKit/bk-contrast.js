// Inspect editable text against an identified white card in paint order.
(function(){
'use strict';
const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
const hex=value=>typeof value==='string'?normalizeHex(value):null;
function contrastOnWhite(color,alpha){
  const channels=[1,3,5].map(i=>{
    const s=(parseInt(color.slice(i,i+2),16)/255)*alpha+1-alpha;
    return s<=0.04045?s/12.92:((s+0.055)/1.055)**2.4;
  });
  return 1.05/(0.05+0.2126*channels[0]+0.7152*channels[1]+0.0722*channels[2]);
}
function simplePaint(p){
  return !p.gradient&&!p.fillPat&&!p.clipBy&&!p.clipMask&&!p.opMask&&!p.tone&&!hasFx(p)&&
    (!p.bm||p.bm==='normal')&&!p.apr&&!hasZig(p)&&!hasPB(p)&&!hasBrush(p)&&!hasWidthPts(p)&&!hasCapFx(p);
}
function isCard(p){
  if(!p.closed||p.subpaths||!simplePaint(p)||hex(p.fill)!=='#ffffff'||(p.opacity??1)!==1)return false;
  if(p.shape?.type==='rect')return true;
  // Plain SVG rectangles imported as four corner nodes do not always have shape metadata.
  const n=p.nodes;if(n?.length!==4)return false;
  return n.every((v,i)=>{
    const a=n[(i+3)%4],b=n[(i+1)%4];
    return v.x===v.inX&&v.x===v.outX&&v.y===v.inY&&v.y===v.outY&&
      ((a.x===v.x&&a.y!==v.y&&b.y===v.y&&b.x!==v.x)||(a.y===v.y&&a.x!==v.x&&b.x===v.x&&b.y!==v.y));
  });
}
function palette(paths){
  const used=new Map();
  for(const p of paths){const c=hex(p.fill);if(c&&isText(p)&&simplePaint(p))used.set(c,(used.get(c)||0)+1);}
  return [...new Set([...Array.from(used).sort((a,b)=>b[1]-a[1]).map(([c])=>c),
    ...(state.swatches||[]).map(s=>hex(s.color)),...paths.map(p=>hex(p.fill))].filter(Boolean))];
}
function inspect(target){
  const paths=currentFramePathsInOrder().filter(p=>p.opacity!==0);
  const scope=state.aiScope,allowed=scope&&new Set(scope.allowedIds.filter(id=>!scope.protectedIds.includes(id)));
  const ids=target??(scope?[...allowed]:state.selectedPaths.length?state.selectedPaths:null);
  const selected=ids&&new Set(ids),colors=palette(paths),findings=[];
  const items=paths.map(p=>{
    const box=bboxOfPath(p);
    const pad=(p.stroke&&p.stroke!=='none'?(p.width||1)/2:0)+(p.shadow?(Math.abs(p.shadow.dist||0)+3*(p.shadow.blur||0)):0)+3*(p.glow?.r||0);
    const bounds={l:box.l-pad,t:box.t-pad,r:box.r+pad,b:box.b+pad};
    return{p,box,bounds,card:isCard(p)?new Path2D(renderPathData(p)):null};
  });
  let checked=0;
  const overlaps=(a,b)=>a.l<b.r&&a.r>b.l&&a.t<b.b&&a.b>b.t;
  for(let i=0;i<items.length;i++){
    const {p,box}=items[i],color=hex(p.fill);
    if(!isText(p)||!color||!simplePaint(p)||(p.stroke&&p.stroke!=='none')||box.l>=box.r||box.t>=box.b)continue;
    let behind;
    for(let j=items.length-1;j>=0;j--){
      if(j===i||!overlaps(box,items[j].bounds))continue;
      if(j<i)behind=items[j];
      break;
    }
    if(!behind?.card||(selected&&!selected.has(p.id)&&!selected.has(behind.p.id)))continue;
    const margin=behind.p.stroke&&behind.p.stroke!=='none'?(behind.p.width||1)/2:0;
    if(![box.l-margin,box.r+margin].every(x=>[box.t-margin,box.b+margin].every(y=>ctx.isPointInPath(behind.card,x,y))))continue;
    checked++;
    const alpha=p.opacity??1,ratio=contrastOnWhite(color,alpha);
    const minimum=p.size>=24||(p.size>=14*96/72&&pptxFont(p.fontKey).bold)?3:4.5;
    if(ratio>=minimum)continue;
    const existing=colors.find(c=>contrastOnWhite(c,alpha)>=minimum);
    const next=existing||['#222222','#000000'].find(c=>contrastOnWhite(c,alpha)>=minimum);
    const reason=p.locked?'ロック中':allowed&&!allowed.has(p.id)?'編集範囲外':p.fillSw!=null?'グローバルカラー連動中':
      !next?'現在の不透明度では基準を満たせません':null;
    findings.push({id:p.id,name:p.name||p.text,cardId:behind.p.id,color,ratio,minimum,reason,
      fix:reason?null:{id:'style.set',params:{target:p.id,fill:next}},
      suggestedRatio:reason?null:contrastOnWhite(next,alpha),source:reason?null:existing?'資料内の色':'標準の濃色'});
  }
  return{checked,findings};
}
const dialog=$('contrastDialog');
let inspected=null;
function show(){
  const result=inspect();inspected={snapshot:snapshot(),selection:state.selectedPaths.slice(),result};
  $('contrastSummary').textContent='背景を白いカードと特定できた文字 '+result.checked+' 件、基準未満 '+result.findings.length+' 件。';
  const list=$('contrastFindings');list.replaceChildren();
  for(const f of result.findings){
    const li=document.createElement('li');
    li.textContent=f.name+' (#'+f.id+')　'+f.ratio.toFixed(2)+' : 1（基準 '+f.minimum+'）　'+
      (f.reason||f.source+' '+f.fix.params.fill+' → '+f.suggestedRatio.toFixed(2)+' : 1');
    list.appendChild(li);
  }
  $('contrastCompare').disabled=!result.findings.some(f=>f.fix);
  if(!dialog.open)dialog.showModal();
}
$('contrastOpen').addEventListener('click',show);
$('contrastClose').addEventListener('click',()=>dialog.close());
$('contrastCompare').addEventListener('click',()=>{
  if(!inspected)return;
  if(snapshot()!==inspected.snapshot||JSON.stringify(state.selectedPaths)!==JSON.stringify(inspected.selection)){show();return;}
  const fixes=inspected.result.findings.map(f=>f.fix).filter(Boolean);
  if(fixes.length){dialog.close();BK_REVIEW.compareTextColors(fixes);}
});
window.BK_CONTRAST={inspect};
})();
