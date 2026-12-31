// Orthographic plate drawings: fit geometry to pixel boundaries before curve simplification.
(function(){
'use strict';
function bounds(loop){
  let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity;
  for(const [x,y] of loop){l=Math.min(l,x);t=Math.min(t,y);r=Math.max(r,x);b=Math.max(b,y);}
  return{l,t,r,b};
}
// Image diagonals identify the four corners of a near-horizontal rectangular plate.
// Average opposite edge vectors so a single pixel step does not set the direction.
function plateAngle(loop){
  let tl=loop[0],tr=tl,br=tl,bl=tl;
  for(const p of loop){
    const [x,y]=p;
    if(x+y<tl[0]+tl[1])tl=p;
    if(x-y>tr[0]-tr[1])tr=p;
    if(x+y>br[0]+br[1])br=p;
    if(x-y<bl[0]-bl[1])bl=p;
  }
  const hx=tr[0]-tl[0]+br[0]-bl[0],hy=tr[1]-tl[1]+br[1]-bl[1];
  const vx=bl[0]-tl[0]+br[0]-tr[0],vy=bl[1]-tl[1]+br[1]-tr[1];
  const angle=Math.atan2(hy-vx,hx+vy);
  if(hy===0&&vx===0)return angle;
  // Fit the middle of the two longer edges separately; blurred corners can
  // shift by a pixel while their straight portions still give a reliable slope.
  const width=Math.hypot(hx,hy)/2,height=Math.hypot(vx,vy)/2;
  const direction=width>=height?angle:angle+Math.PI/2;
  const cos=Math.cos(direction),sin=Math.sin(direction);
  const mx=(tl[0]+br[0])/2,my=(tl[1]+br[1])/2;
  const sides=[{n:0,u:0,v:0,uu:0,uv:0},{n:0,u:0,v:0,uu:0,uv:0}];
  for(const [x,y] of loop){
    const u=(x-mx)*cos+(y-my)*sin,v=(y-my)*cos-(x-mx)*sin;
    if(Math.abs(u)>.35*Math.max(width,height)||Math.abs(v)<.35*Math.min(width,height))continue;
    const s=sides[v<0?0:1];s.n++;s.u+=u;s.v+=v;s.uu+=u*u;s.uv+=u*v;
  }
  if(sides.some(s=>s.n<3))return angle;
  const variance=sides.reduce((sum,s)=>sum+s.uu-s.u*s.u/s.n,0);
  const covariance=sides.reduce((sum,s)=>sum+s.uv-s.u*s.v/s.n,0);
  return variance>0?angle+Math.atan(covariance/variance):angle;
}
function rectangle(loop){
  const box=bounds(loop),{l,t,r,b}=box,w=r-l,h=b-t;
  if(Math.min(w,h)<10)return null;
  // Average the central half of each edge. The extreme pixel corners of a
  // rotated line sit outside the real edge, which inflates small dimensions.
  const sums=[0,0,0,0],counts=[0,0,0,0];
  for(const [x,y] of loop){
    if(Math.abs(y-(t+b)/2)<=h/4){
      const i=x<(l+r)/2?0:2;sums[i]+=x;counts[i]++;
    }
    if(Math.abs(x-(l+r)/2)<=w/4){
      const i=y<(t+b)/2?1:3;sums[i]+=y;counts[i]++;
    }
  }
  if(counts.includes(0))return null;
  const [left,top,right,bottom]=sums.map((value,i)=>value/counts[i]);
  if(loopArea(loop)<.96*(right-left)*(bottom-top))return null;
  if(loop.some(([x,y])=>Math.min(Math.abs(x-left),Math.abs(right-x),Math.abs(y-top),Math.abs(bottom-y))>1.5))return null;
  return {l:left,t:top,r:right,b:bottom};
}
function centreRect(outer,inner){
  if(!inner)return null;
  const gaps=[inner.l-outer.l,inner.t-outer.t,outer.r-inner.r,outer.b-inner.b];
  const thick=gaps.reduce((a,b)=>a+b,0)/4;
  if(Math.min(...gaps)<=0||Math.max(...gaps)-Math.min(...gaps)>Math.max(1.5,thick*.3)||
    thick>.2*Math.min(outer.r-outer.l,outer.b-outer.t))return null;
  return{l:(outer.l+inner.l)/2,t:(outer.t+inner.t)/2,r:(outer.r+inner.r)/2,b:(outer.b+inner.b)/2};
}
function circle(loop){
  // Polygon centroid and area radius avoid bias from horizontal/vertical pixel steps.
  const area=loopAreaSigned(loop),r=Math.sqrt(Math.abs(area)/Math.PI);
  const box=bounds(loop);
  if(r<3||Math.abs(area)>=.96*(box.r-box.l)*(box.b-box.t))return null;
  let cx=0,cy=0;
  for(let i=0;i<loop.length;i++){
    const [x,y]=loop[i],[u,v]=loop[(i+1)%loop.length],cross=x*v-u*y;
    cx+=(x+u)*cross;cy+=(y+v)*cross;
  }
  cx/=6*area;cy/=6*area;
  let sum=0,max=0;
  for(const [x,y] of loop){const e=Math.abs(Math.hypot(x-cx,y-cy)-r);sum+=e*e;max=Math.max(max,e);}
  if(max>Math.max(1.2,r*.07)||Math.sqrt(sum/loop.length)>Math.max(.52,r*.027))return null;
  return{cx,cy,r};
}
function ring(region){
  if(region.holes.length!==1)return null;
  const outer=circle(region.outer),inner=circle(region.holes[0]);
  if(!outer||!inner||inner.r>=outer.r||inner.r<outer.r*.4||
    Math.hypot(outer.cx-inner.cx,outer.cy-inner.cy)>Math.max(1,outer.r*.04))return null;
  return{cx:(outer.cx+inner.cx)/2,cy:(outer.cy+inner.cy)/2,r:(outer.r+inner.r)/2};
}
function detect(raster){
  const w=raster.width,h=raster.height;
  const seg=inkPaperSplit(raster.getContext('2d').getImageData(0,0,w,h).data,w,h,50,.995);
  if(!seg)return[];
  const loops=traceLoops(seg.label,w,h,0).filter(lp=>loopArea(lp)>=12);
  if(loops.length>1500)throw new Error('輪郭が多すぎます。板の正面図を切り抜いてください。');
  const regions=groupLoopsToRegions(loops),plates=[];
  for(const region of regions){
    const raw=bounds(region.outer);
    if(raw.l===0||raw.t===0||raw.r===w||raw.b===h)continue;
    const angle=plateAngle(region.outer),cos=Math.cos(angle),sin=Math.sin(angle);
    const toPlate=([x,y])=>[x*cos+y*sin,y*cos-x*sin];
    const inPlate=loop=>angle===0?loop:loop.map(toPlate);
    const outer=rectangle(inPlate(region.outer));
    if(!outer)continue;
    const inner=region.holes.map(hole=>centreRect(outer,rectangle(inPlate(hole)))).find(Boolean);
    const box=inner||outer,holes=[];
    let skipped=0;
    if(inner){
      for(const child of regions){
        if(child===region)continue;
        const rawChild=bounds(child.outer);
        if(rawChild.l<raw.l||rawChild.t<raw.t||rawChild.r>raw.r||rawChild.b>raw.b)continue;
        const b=bounds(inPlate(child.outer));
        if(b.l<=box.l||b.r>=box.r||b.t<=box.t||b.b>=box.b)continue;
        const fit=ring(child);
        if(fit)holes.push(fit);else skipped++;
      }
    }else{
      for(const hole of region.holes){const fit=circle(hole);if(fit)holes.push(fit);else skipped++;}
    }
    for(const hole of holes)[hole.cx,hole.cy]=toPlate([hole.cx,hole.cy]);
    holes.sort((a,b)=>a.cy-b.cy||a.cx-b.cx);
    plates.push({box,holes,angle,skipped,outlined:!!inner});
  }
  const area=p=>(p.box.r-p.box.l)*(p.box.b-p.box.t);
  return plates.sort((a,b)=>area(b)-area(a));
}
const dialog=$('plateDialog'),view=$('plateOverlay');
let raster=null,plates=[],chosen=null,enabled=[];
const mm=n=>Number(n.toFixed(4));
function calibrated(){
  const width=$('plateWidth').valueAsNumber;
  if(!chosen||!Number.isFinite(width)||width<=0)return null;
  const {l,r,t,b}=chosen.box,k=width/(r-l),height=(b-t)*k;
  const holes=chosen.holes.map(({cx,cy,r})=>({cx:(cx-l)*k,cy:(cy-t)*k,r:r*k}));
  if(!Number.isFinite(height)||height<=0||holes.some(h=>![h.cx,h.cy,h.r].every(Number.isFinite)||h.r<=0))return null;
  return{width,height,holes};
}
function draw(){
  const ctx=view.getContext('2d');
  view.width=raster.width;view.height=raster.height;ctx.drawImage(raster,0,0);
  if(!$('plateLines').checked||!chosen)return;
  ctx.save();ctx.rotate(chosen.angle);
  const {l,r,t,b}=chosen.box;ctx.strokeStyle='#00a68a';ctx.lineWidth=Math.max(1,raster.width/420);ctx.strokeRect(l,t,r-l,b-t);
  ctx.strokeStyle='#d33b71';
  chosen.holes.forEach(({cx,cy,r},i)=>{if(enabled[i]){ctx.beginPath();ctx.arc(cx,cy,r,0,2*Math.PI);ctx.stroke();}});
  ctx.restore();
}
function update(){
  draw();
  const model=calibrated(),list=$('plateHoles');list.replaceChildren();
  const n=enabled.filter(Boolean).length,box=chosen.box;
  let invalid=false;
  const selected=chosen.holes.filter((_,i)=>enabled[i]);
  for(let i=0;i<selected.length;i++){
    const h=selected[i];
    if(h.cx-h.r<=box.l||h.cx+h.r>=box.r||h.cy-h.r<=box.t||h.cy+h.r>=box.b||
      selected.slice(0,i).some(q=>Math.hypot(q.cx-h.cx,q.cy-h.cy)<=q.r+h.r))invalid=true;
  }
  $('plateCopy').disabled=$('plateSave').disabled=!model||invalid;
  const info=model?'幅 '+mm(model.width)+' × 高さ '+mm(model.height)+' mm。':'板の実幅をmmで入力してください。';
  const degrees=chosen.angle*180/Math.PI;
  const tilt=Math.abs(degrees)>=.05?' 原画の傾き '+degrees.toFixed(1)+'° を補正。':'';
  $('plateReport').textContent=info+' '+(chosen.outlined?'線の中心で推定。':'塗りの境界で推定。')+tilt+' 丸穴 '+n+' 個。'+
    (chosen.skipped?' 丸穴と判定できない内側の輪郭 '+chosen.skipped+' 件を除外。':'')+(invalid?' 重なる穴または外形にかかる穴の選択を外してください。':'');
  chosen.holes.forEach((_,i)=>{
    const label=document.createElement('label'),check=document.createElement('input');
    check.type='checkbox';check.checked=enabled[i];check.onchange=()=>{enabled[i]=check.checked;update();};
    const h=model?.holes[i];
    label.append(check,'丸穴 '+(i+1)+(h?'　φ'+mm(2*h.r)+' mm　板の左端から '+mm(h.cx)+'、上端から '+mm(h.cy)+' mm':''));list.appendChild(label);
  });
}
function choose(){
  chosen=plates[Number($('plateChoice').value)];
  enabled=chosen.holes.map(()=>true);$('plateWidth').value='';update();
}
function open(){
  if(!traceImage||!underlayBounds){setStatus('画像トレースの「画像を開く」で板の正面図を読み込んでください');return;}
  const img=traceImage.img,scale=Math.min(1,1024/Math.max(img.naturalWidth,img.naturalHeight));
  raster=document.createElement('canvas');raster.width=Math.max(1,Math.round(img.naturalWidth*scale));raster.height=Math.max(1,Math.round(img.naturalHeight*scale));
  raster.getContext('2d',{willReadFrequently:true}).drawImage(img,0,0,raster.width,raster.height);
  let message='長方形の板が見つかりません。図の周囲に余白を残して正面図を切り抜いてください。';
  try{plates=detect(raster);}catch(e){plates=[];message=e.message;}
  const select=$('plateChoice');select.replaceChildren();
  plates.forEach((p,i)=>select.add(new Option('候補 '+(i+1)+'（'+Math.round(p.box.r-p.box.l)+' × '+Math.round(p.box.b-p.box.t)+' px）',String(i))));
  $('plateChoiceRow').style.display=plates.length>1?'':'none';$('plateLines').checked=true;
  if(plates.length)choose();
  else{chosen=null;enabled=[];draw();$('plateWidth').value='';$('plateHoles').replaceChildren();$('plateReport').textContent=message;$('plateCopy').disabled=$('plateSave').disabled=true;}
  dialog.showModal();
}
function svg(){
  const model=calibrated();if(!model||$('plateSave').disabled)throw new Error('板の候補と実幅を確認してください');
  const {width:w,height:h}=model;
  const root=el('svg',{xmlns:NS,'data-bezierkit-plate':'1',width:w+'mm',height:h+'mm',viewBox:'0 0 '+w+' '+h,fill:'none',stroke:'#172b4d','stroke-width':Math.min(w,h)/300});
  root.appendChild(el('rect',{x:0,y:0,width:w,height:h}));
  model.holes.forEach(({cx,cy,r},i)=>{if(enabled[i])root.appendChild(el('circle',{cx,cy,r}));});
  return new XMLSerializer().serializeToString(root);
}
$('plateOpen').onclick=open;$('plateClose').onclick=()=>dialog.close();$('plateChoice').onchange=choose;
$('plateWidth').oninput=()=>{if(chosen)update();};$('plateLines').onchange=draw;
$('plateSave').onclick=()=>{const name=askFilename('板図面.svg','.svg');if(name)downloadBlob(new Blob([svg()],{type:'image/svg+xml'}),name);};
$('plateCopy').onclick=async()=>{try{await navigator.clipboard.writeText(svg());$('plateReport').textContent+=' コピーしました。';}
  catch(_){$('plateReport').textContent+=' コピーできません。「実寸SVGを保存」を使ってください。';}};
})();
