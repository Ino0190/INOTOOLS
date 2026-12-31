'use strict';

// Normalize a single open SVG stroke to cubic segments before deforming it.
function openCurve(d,axis) {
  if(!d || /[^MmLlHhVvCcSsQqTtAa0-9eE,.\s+-]/.test(d))return null;
  const tokens=d.match(/[MmLlHhVvCcSsQqTtAa]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g)||[];
  const segments=[];
  let i=0,cmd='',at=[0,0],started=false,last='',control;
  const mix=(a,b,f)=>[a[0]+(b[0]-a[0])*f,a[1]+(b[1]-a[1])*f];
  while(i<tokens.length){
    if(/^[a-z]$/i.test(tokens[i]))cmd=tokens[i++];
    const op=cmd.toUpperCase(),n={M:2,L:2,H:1,V:1,C:6,S:4,Q:4,T:2,A:7}[op];
    if(!n)return null;
    const coords=[];
    for(let j=0;j<n;j++){
      const token=tokens[i];
      if(op==='A'&&(j===3||j===4)){
        if(!token||!/[01]/.test(token[0]))return null;
        coords.push(Number(token[0]));
        if(token.length===1)i++;else tokens[i]=token.slice(1);
      }else{
        if(!token||!Number.isFinite(Number(token)))return null;
        coords.push(Number(token));i++;
      }
    }
    const rel=cmd!==op,pair=j=>[coords[j]+(rel?at[0]:0),coords[j+1]+(rel?at[1]:0)];
    if(op==='M'){
      if(started)return null;
      at=pair(0);started=true;cmd=rel?'l':'L';continue;
    }
    if(!started)return null;
    const end=op==='H'?[coords[0]+(rel?at[0]:0),at[1]]:
      op==='V'?[at[0],coords[0]+(rel?at[1]:0)]:pair(n-2);
    if(op==='A'){
      segments.push(...arcSegments(at,end,...coords.slice(0,5)));at=end;last=op;continue;
    }
    let a=mix(at,end,1/3),b=mix(at,end,2/3);
    if(op==='C'||op==='S'){
      a=op==='C'?pair(0):(last==='C'||last==='S'?mix(at,control,-1):at);
      b=pair(n-4);control=b;
    }else if(op==='Q'||op==='T'){
      control=op==='Q'?pair(0):(last==='Q'||last==='T'?mix(at,control,-1):at);
      a=mix(at,control,2/3);b=mix(end,control,2/3);
    }
    segments.push([at,a,b,end]);at=end;last=op;
  }
  return curveGeometry(segments,axis);
}
// Put the stroke in a local coordinate system. The displacement is perpendicular
// to its direction. A returning stroke uses distance along the curve as its clock.
function curveGeometry(segments,axis){
  if(!segments.length)return null;
  const start=segments[0][0],end=segments.at(-1)[3];
  const dx=end[0]-start[0],dy=end[1]-start[1],chord=Math.hypot(dx,dy);
  if(chord<.000001)return null;
  if(!axis){
    const step=Math.PI/24;
    let bin=Math.round(Math.atan2(dy,dx)/step);
    bin=(bin%24+24)%24;
    if(bin>12)bin-=24;
    axis=bin===0?[1,0]:bin===12?[0,1]:[Math.cos(bin*step),Math.sin(bin*step)];
  }
  const [ax,ay]=axis;
  const local=ax===1&&ay===0?segments:segments.map(s=>s.map(([x,y])=>[x*ax+y*ay,-x*ay+y*ax]));
  const first=local[0][0],last=local.at(-1)[3],dir=Math.sign(last[0]-first[0]);
  const monotone=dir&&local.every(s=>s.slice(1).every((p,j)=>dir*(p[0]-s[j][0])>=-.00001));
  const curve={segments:local,axis,left:Math.min(first[0],last[0]),width:Math.abs(last[0]-first[0]),dir};
  if(monotone)return curve;
  let length=0;
  curve.distances=local.map(s=>{
    const table=[length];let prev=s[0];
    for(let j=1;j<=16;j++){
      const p=cubicAt(s,j/16);length+=Math.hypot(p[0]-prev[0],p[1]-prev[1]);table.push(length);prev=p;
    }
    return table;
  });
  if(length<.000001)return null;
  curve.left=0;curve.width=length;
  return curve;
}

function arcSegments(start,end,rx,ry,rotation,large,sweep){
  if(start[0]===end[0]&&start[1]===end[1])return [];
  rx=Math.abs(rx);ry=Math.abs(ry);
  if(!rx||!ry)return [[start,[0,1].map(i=>(2*start[i]+end[i])/3),[0,1].map(i=>(start[i]+2*end[i])/3),end]];
  const angle=rotation*Math.PI/180,cos=Math.cos(angle),sin=Math.sin(angle);
  const dx=(start[0]-end[0])/2,dy=(start[1]-end[1])/2;
  const x=(cos*dx+sin*dy)/rx,y=(-sin*dx+cos*dy)/ry;
  const n=x*x+y*y,scale=Math.max(1,Math.sqrt(n));
  const factor=(large===sweep?-1:1)*Math.sqrt(Math.max(0,1/n-1));
  const cx=factor*y,cy=-factor*x;
  const a=Math.atan2(-cy+y,-cx+x),b=Math.atan2(-cy-y,-cx-x);
  let delta=b-a;if(sweep&&delta<0)delta+=2*Math.PI;if(!sweep&&delta>0)delta-=2*Math.PI;
  const center=[(start[0]+end[0])/2+cos*rx*cx-sin*ry*cy,(start[1]+end[1])/2+sin*rx*cx+cos*ry*cy];
  rx*=scale;ry*=scale;
  const at=(x,y)=>[center[0]+cos*rx*x-sin*ry*y,center[1]+sin*rx*x+cos*ry*y];
  const pieces=[],count=Math.max(1,Math.ceil(Math.abs(delta)/(Math.PI/2))),step=delta/count,k=4/3*Math.tan(step/4);
  let prev=start;
  for(let i=0;i<count;i++){
    const u=a+step*i,v=u+step,cu=Math.cos(u),su=Math.sin(u),cv=Math.cos(v),sv=Math.sin(v);
    const last=i+1===count?end:at(cv,sv);
    pieces.push([prev,at(cu-k*su,su+k*cu),at(cv+k*sv,sv-k*cv),last]);prev=last;
  }
  return pieces;
}

function strokePathData(el){
  if(el.localName==='path')return el.getAttribute('d');
  if(el.localName==='line'){
    const coords=['x1','y1','x2','y2'].map(name=>{
      const value=(el.getAttribute(name)||'0').trim();
      return /^[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?(?:px)?$/i.test(value)?parseFloat(value):NaN;
    });
    if(coords.every(Number.isFinite))return 'M'+coords.slice(0,2).join(' ')+' L'+coords.slice(2).join(' ');
  }
  if(el.localName==='polyline'&&el.points.numberOfItems>=2){
    return Array.from(el.points,(p,i)=>(i?'L':'M')+p.x+' '+p.y).join(' ');
  }
  return null;
}
function pathForMotion(el,d){
  if(el.localName==='path')return el;
  const path=el.ownerDocument.createElementNS(el.namespaceURI,'path');
  for(const a of el.attributes){
    if(!['x1','y1','x2','y2','points'].includes(a.localName))path.setAttributeNS(a.namespaceURI,a.name,a.value);
  }
  path.setAttribute('data-moviekit-shape',el.localName);
  path.setAttribute('d',d);
  while(el.firstChild)path.append(el.firstChild);
  el.replaceWith(path);return path;
}

function cubicAt(s,t) {
  const u=1-t;
  return [0,1].map(k=>u*u*u*s[0][k]+3*u*u*t*s[1][k]+3*u*t*t*s[2][k]+t*t*t*s[3][k]);
}
function curveMidY(curve){
  const x=curve.left+curve.width/2;
  if(curve.distances){
    const i=curve.distances.findIndex(table=>table.at(-1)>=x),table=curve.distances[i];
    const j=table.findIndex(d=>d>=x),prev=Math.max(0,j-1);
    const fraction=(x-table[prev])/(table[j]-table[prev]||1);
    return cubicAt(curve.segments[i],(prev+fraction)/(table.length-1))[1];
  }
  const s=curve.segments.find(s=>(s[0][0]-x)*(s[3][0]-x)<=0);
  let lo=0,hi=1;
  for(let i=0;i<18;i++){
    const t=(lo+hi)/2;
    if((cubicAt(s,t)[0]<x)===(s[3][0]>s[0][0]))lo=t;else hi=t;
  }
  return cubicAt(s,(lo+hi)/2)[1];
}
function strokePaint(path,name) {
  for(let el=path;el;el=el.parentElement){
    const value=el.style?.getPropertyValue(name)||el.getAttribute(name);
    if(value&&value!=='inherit')return value.trim();
  }
  return name==='fill'?'black':'none';
}
function curveTrack(path){return path.querySelector(':scope > animate[attributeName="d"]');}
function curveStacks(parts){
  const parents=new Map(),eligible=new Map();
  for(const p of parts){
    const data=strokePathData(p);
    if(!data||strokePaint(p,'stroke')==='none')continue;
    const curve=openCurve(data);if(!curve)continue;
    if(p.localName!=='line'&&strokePaint(p,'fill')!=='none'){
      // A straight stroke encloses no area even when the SVG omits fill="none".
      const first=curve.segments[0][0],last=curve.segments.at(-1)[3];
      const dx=last[0]-first[0],dy=last[1]-first[1],eps=Math.hypot(dx,dy)*.00001;
      if(curveTrack(p)||curve.segments.some(s=>s.some(([x,y])=>Math.abs(dx*(y-first[1])-dy*(x-first[0]))>eps)))continue;
    }
    const track=curveTrack(p);
    if(track && (track.getAttribute('repeatCount')!=='indefinite'||(track.getAttribute('calcMode')||'linear')!=='linear'||
       !track.getAttribute('values')||p.querySelectorAll(':scope > animate[attributeName="d"]').length!==1))continue;
    let lines=parents.get(p.parentElement);if(!lines){lines=[];parents.set(p.parentElement,lines);}
    const start=curve.segments[0][0][0],end=curve.segments.at(-1)[3][0];
    const family=JSON.stringify([p.getAttribute('transform'),curve.axis]);
    lines.push({p,left:Math.min(start,end),width:Math.abs(end-start),length:curve.width,y:curveMidY(curve),family});
  }
  for(const [parent,lines] of parents){
    const members=[];
    // Nearby strokes share a span along their common direction. Sort each stack just once.
    const bands=[],byTransform=new Map();
    for(const line of lines.sort((a,b)=>a.left-b.left)){
      const active=(byTransform.get(line.family)||[]).filter(b=>b.left+b.width>line.left);
      let band=active.find(b=>Math.min(b.left+b.width,line.left+line.width)-line.left>=.8*Math.max(b.width,line.width));
      if(!band){band={left:line.left,width:line.width,lines:[]};bands.push(band);active.push(band);}
      band.lines.push(line);byTransform.set(line.family,active);
    }
    for(const band of bands){
      const peers=band.lines.sort((a,b)=>a.y-b.y);
      peers.forEach((line,rank)=>{
        const neighbor=peers[rank?rank-1:1];
        const gap=neighbor?Math.abs(neighbor.y-line.y):0;
        const spacing=gap>line.width*.0001&&gap<line.width*.3?gap:line.length*.05;
        const stamp=line.p.getAttribute('data-moviekit-weave');
        const duration=line.p.getAttribute('data-moviekit-weave-period')||curveTrack(line.p)?.getAttribute('dur')||'';
        const seconds=parseFloat(duration)/(duration.endsWith('ms')?1000:1);
        const settings={period:seconds>=.25&&seconds<=15?seconds:5,strength:stamp===null?100:clamp(Number(stamp)||0,-150,150)};
        eligible.set(line.p,{lines:[line.p],band,rank,spacing,settings});members.push(line.p);
      });
    }
    for(let group=parent;group;group=group.parentElement){
      if(group.localName!=='g'||!members.length)continue;
      const entry=eligible.get(group);
      if(entry)members.forEach(p=>entry.lines.push(p));
      else eligible.set(group,{lines:members.slice(),settings:eligible.get(members[0]).settings});
    }
  }
  return eligible;
}
function bendCurve(curve,t,rank,amount,divisions) {
  const phase=t+.16*Math.sin(rank*Math.PI/3)*Math.sin(Math.PI*t)**2;
  const beat=Math.sin(Math.PI*phase)**2;
  const center=.5+.13*Math.sin(2*Math.PI*phase)+.025*beat*Math.sin(rank*1.7);
  const radius=.34,peak=amount*beat;
  function displacement(x){
    const q=((x-curve.left)/curve.width-center)/radius;
    if(Math.abs(q)>=1)return [0,0];
    return [peak*(1+Math.cos(Math.PI*q))/2,-peak*Math.PI*Math.sin(Math.PI*q)/(2*radius*curve.width)];
  }
  const number=x=>Number(x.toFixed(3));
  const [ax,ay]=curve.axis;
  const point=(x,y)=>number(x*ax-y*ay)+' '+number(x*ay+y*ax);
  let result='';
  for(const [index,s] of curve.segments.entries()){
    const steps=divisions[index];
    function knot(u){
      const p=cubicAt(s,u),v=1-u;
      const slope=k=>3*(v*v*(s[1][k]-s[0][k])+2*v*u*(s[2][k]-s[1][k])+u*u*(s[3][k]-s[2][k]));
      const dx=slope(0),dy=slope(1);
      let at=p[0],speed=dx;
      if(curve.distances){
        const table=curve.distances[index],k=u*(table.length-1),j=Math.min(Math.floor(k),table.length-2);
        at=table[j]+(k-j)*(table[j+1]-table[j]);speed=Math.hypot(dx,dy);
        if(curve.dir<0){at=curve.width-at;speed=-speed;}
      }
      const [offset,gradient]=displacement(at);
      return {x:p[0],y:p[1]+offset,dx:dx/(3*steps),dy:(dy+gradient*speed)/(3*steps)};
    }
    let a=knot(0);
    if(!result)result='M'+point(a.x,a.y);
    for(let j=1;j<=steps;j++){
      const b=knot(j/steps);
      result+=' C'+[point(a.x+a.dx,a.y+a.dy),point(b.x-b.dx,b.y-b.dy),point(b.x,b.y)].join(' ');a=b;
    }
  }
  return result;
}
// Use a short shared loop when the periods meet. Otherwise sample through the
// editable source duration, retaining both phases at every time in the clip.
function combinedWaveDuration(base,period,seconds){
  for(let i=1;i*base<=seconds+.000001;i++){
    const cycles=i*base/period;
    if(Math.abs(cycles-Math.round(cycles))<.000001)return i*base;
  }
  return seconds;
}

function weaveCurves(parts,targets,strength,period,savedRise){
  const stacks=curveStacks(parts),lines=new Set();
  for(const el of targets){
    const entry=stacks.get(el);
    if(!entry)throw Error('輪郭が閉じていないSVGの線を選んでください');
    entry.lines.forEach(p=>lines.add(p));
    el.querySelector(':scope > animateTransform[data-moviekit-motion]')?.remove();
  }
  const counts=new Map();
  for(const path of lines){
    const {band}=stacks.get(path);counts.set(band,(counts.get(band)||0)+1);
  }
  for(const el of lines){
    const {rank,spacing,band}=stacks.get(el);
    const needsFill=strokePaint(el,'fill')!=='none';
    const path=pathForMotion(el,strokePathData(el));
    if(needsFill)path.style.setProperty('fill','none');
    const rise=savedRise??(band.lines.length===1||rank>0&&(counts.get(band)===1||rank%2===1));
    const amount=(rise?-2.65:1.25)*spacing*strength/100;
    path.querySelector(':scope > animateTransform[data-moviekit-motion]')?.remove();
    let track=curveTrack(path),metadata=path.querySelector(':scope > metadata[data-moviekit-weave-source]');
    if(!metadata){
      metadata=path.ownerDocument.createElementNS(path.namespaceURI,'metadata');
      metadata.setAttribute('data-moviekit-weave-source','');
      metadata.textContent=JSON.stringify({d:path.getAttribute('d'),values:track?.getAttribute('values'),dur:track?.getAttribute('dur'),times:track?.getAttribute('keyTimes')});
      path.prepend(metadata);
    }
    const source=JSON.parse(metadata.textContent);
    const axis=openCurve(source.d)?.axis;
    const poses=(source.values||source.d).split(';').map(d=>openCurve(d.trim(),axis));
    if(poses.some(p=>!p||p.segments.length!==poses[0].segments.length))throw Error('波線の各コマを同じ構成の開いたパスにしてください');
    const stops=source.times?source.times.split(';').map(Number):poses.map((_,i)=>i/Math.max(1,poses.length-1));
    function pose(t){
      if(poses.length===1)return poses[0];
      let i=0;while(i+1<stops.length&&stops[i+1]<=t)i++;
      const a=poses[i],b=poses[i+1];if(!b||t===stops[i])return a;
      const u=(t-stops[i])/(stops[i+1]-stops[i]),lerp=(x,y)=>x+(y-x)*u;
      const [ax,ay]=a.axis;
      const world=a.segments.map((s,k)=>s.map((p,j)=>{
        const q=b.segments[k][j],x=lerp(p[0],q[0]),y=lerp(p[1],q[1]);
        return [x*ax-y*ay,x*ay+y*ax];
      }));
      return curveGeometry(world,a.axis)||a;
    }
    // Identical subdivision in every pose keeps SVG interpolation continuous even
    // when an animated source moves the control points horizontally.
    const divisions=poses[0].segments.map((_,j)=>poses.reduce((n,p)=>
      Math.max(n,Math.ceil(24*(p.distances?p.distances[j].at(-1)-p.distances[j][0]:Math.abs(p.segments[j][3][0]-p.segments[j][0][0]))/p.width)),1));
    let duration=period,frames;
    const base=parseFloat(source.dur)/(source.dur?.endsWith('ms')?1000:1);
    if(path.parentElement.hasAttribute('data-moviekit-swell')&&source.values&&base>=.25&&base<=15){
      const hint=Number(path.ownerSVGElement.getAttribute('data-moviekit-duration'));
      const seconds=hint>0&&hint<=3600?hint:base;
      duration=combinedWaveDuration(base,period,seconds);
      const steps=Math.max(48,Math.ceil(duration*30));
      frames=Array.from({length:steps+1},(_,i)=>{
        const time=i*duration/steps;
        return bendCurve(pose((time%base)/base),(time%period)/period,rank,amount,divisions);
      });
      path.setAttribute('data-moviekit-weave-period',period);
      path.setAttribute('data-moviekit-weave-direction',rise?'up':'down');
    }else{
      frames=Array.from({length:49},(_,i)=>{const t=(i%48)/48;return bendCurve(pose(t),t,rank,amount,divisions);});
    }
    if(!track){track=path.ownerDocument.createElementNS(path.namespaceURI,'animate');track.setAttribute('attributeName','d');path.append(track);}
    if(!source.values)track.setAttribute('data-moviekit-static-base','');
    path.setAttribute('d',frames[0]);path.setAttribute('data-moviekit-weave',strength);
    track.removeAttribute('keyTimes');track.setAttribute('dur',duration+'s');track.setAttribute('repeatCount','indefinite');
    track.setAttribute('values',frames.join(';'));
  }
}

function restoreCurve(path){
  const metadata=path.querySelector(':scope > metadata[data-moviekit-weave-source]');
  if(!metadata)return;
  const source=JSON.parse(metadata.textContent),track=curveTrack(path);
  path.setAttribute('d',source.d);path.removeAttribute('data-moviekit-weave');
  path.removeAttribute('data-moviekit-weave-period');path.removeAttribute('data-moviekit-weave-direction');
  if(source.values){
    track.setAttribute('values',source.values);track.setAttribute('dur',source.dur);
    if(source.times)track.setAttribute('keyTimes',source.times);else track.removeAttribute('keyTimes');
  }else track.remove();
  metadata.remove();
}
