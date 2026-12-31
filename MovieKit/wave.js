'use strict';

// A wave group contains paths with compatible, evenly spaced looping morphs.
function waveSettings(group) {
  if(group.localName!=='g')return null;
  const shapes=Array.from(group.children).filter(el=>Object.hasOwn(svgPartNames,el.localName));
  if(shapes.length<2 || group.querySelector(':scope > path > animate[data-moviekit-static-base]'))return null;
  let period;
  for(const path of shapes){
    if(path.localName!=='path')return null;
    const tracks=path.querySelectorAll(':scope > animate[attributeName="d"]');
    if(tracks.length!==1)return null;
    const track=tracks[0];
    let base;
    if(group.hasAttribute('data-moviekit-swell')&&path.hasAttribute('data-moviekit-weave-period')){
      try{base=JSON.parse(path.querySelector(':scope > metadata[data-moviekit-weave-source]')?.textContent);}
      catch{return null;}
    }
    const dur=/^([\d.]+)(ms|s)$/.exec(base?.dur||track.getAttribute('dur')||'');
    if(!dur || track.getAttribute('repeatCount')!=='indefinite' || (track.getAttribute('calcMode')||'linear')!=='linear')return null;
    const seconds=Number(dur[1])/(dur[2]==='ms'?1000:1);
    if(!(seconds>=.25&&seconds<=15) || (period!==undefined&&period!==seconds))return null;
    period=seconds;
    const values=(base?.values||track.getAttribute('values')||'').split(';').map(v=>v.trim());
    if(values.length<3||values[0]!==values.at(-1)||/[aA]/.test(values[0]))return null;
    const topology=v=>v.replace(numericPart,'#').replace(/[\s,]+/g,'');
    const signature=topology(values[0]);
    if(!signature.includes('#')||values.some(v=>topology(v)!==signature))return null;
    const keyTimes=base?base.times:track.getAttribute('keyTimes');
    if(keyTimes){
      const times=keyTimes.split(';').map(Number);
      if(times.length!==values.length||times.some((t,i)=>!Number.isFinite(t)||Math.abs(t-i/(times.length-1))>.000001))return null;
    }
  }
  const strength=Number(group.getAttribute('data-moviekit-wave-strength')??100);
  return {mode:group.getAttribute('data-moviekit-wave-mode')==='cross'?'cross':'parallel',
    strength:Number.isFinite(strength)?clamp(strength,0,150):100,period};
}

function setWaveMotion(group,mode,strength,period) {
  const paths=Array.from(group.children).filter(el=>el.localName==='path');
  const layered=[];
  paths.forEach((path,line)=>{
    if(path.hasAttribute('data-moviekit-weave-period')){
      layered.push({path,strength:Number(path.getAttribute('data-moviekit-weave')),period:Number(path.getAttribute('data-moviekit-weave-period')),
        rise:path.getAttribute('data-moviekit-weave-direction')==='up'});
    }
    restoreCurve(path);
    const track=path.querySelector(':scope > animate[attributeName="d"]');
    let original=path.querySelector(':scope > metadata[data-moviekit-wave-source]');
    if(!original){
      original=path.ownerDocument.createElementNS(path.namespaceURI,'metadata');
      original.setAttribute('data-moviekit-wave-source','');
      original.textContent=track.getAttribute('values');
      path.prepend(original);
    }
    const cycle=original.textContent.split(';').slice(0,-1);
    let frames=cycle;
    if(strength!==100){
      // Scale excursions about each coordinate's cycle mean, including Bézier handles.
      const numbers=cycle.map(d=>Array.from(d.matchAll(numericPart),m=>Number(m[0])));
      const center=numbers[0].map((_,i)=>numbers.reduce((sum,frame)=>sum+frame[i],0)/numbers.length);
      frames=cycle.map(d=>{
        let i=0;
        return d.replace(numericPart,value=>{
          const rest=center[i++];
          return Number((rest+(Number(value)-rest)*strength/100).toFixed(4));
        });
      });
    }
    if(mode==='cross'&&line%2===1){
      const backwards=[frames[0],...frames.slice(1).reverse()];
      if(frames.every((d,i)=>d===backwards[i])){
        // Reversing an out-and-back morph plays the same poses. Start the
        // neighboring line at its farthest pose instead (typically half a cycle).
        const start=frames[0].match(numericPart).map(Number);
        let peak=0,largest=0;
        frames.forEach((d,i)=>{
          const distance=d.match(numericPart).reduce((sum,n,k)=>sum+(Number(n)-start[k])**2,0);
          if(distance>largest){largest=distance;peak=i;}
        });
        frames=frames.slice(peak).concat(frames.slice(0,peak));
      }else frames=backwards;
    }
    path.setAttribute('d',frames[0]);
    track.setAttribute('values',[...frames,frames[0]].join(';'));
    track.setAttribute('dur',period+'s');
  });
  group.setAttribute('data-moviekit-wave-mode',mode);
  group.setAttribute('data-moviekit-wave-strength',strength);
  if(layered.length){
    const parts=svgParts(group.ownerSVGElement);
    for(const line of layered)weaveCurves(parts,[line.path],line.strength,line.period,line.rise);
  }
}

// Tint one group at a time in a detached frame. Clipping, transforms and layers in
// front of the group take part in the hit test just as they do in the preview.
async function pickSvgGroup(svg,groups,x,y,reach,nodes) {
  if(!groups.length)return -1;
  const serialize=new XMLSerializer(),pixel=document.createElement('canvas');
  const radius=reach?8:0,size=radius*2+1;
  pixel.width=pixel.height=size;
  const g=pixel.getContext('2d',{willReadFrequently:true});
  async function sample(){
    const xml=serialize.serializeToString(svg);
    const image=await imageFrom(new Blob([xml],{type:'image/svg+xml'}));
    const iw=image.naturalWidth,ih=image.naturalHeight;
    const w=reach?reach.x*iw*size:1,h=reach?reach.y*ih*size:1;
    const cx=Math.floor(x*iw)+.5,cy=Math.floor(y*ih)+.5;
    g.clearRect(0,0,size,size);
    g.drawImage(image,cx-w/2,cy-h/2,w,h,0,0,size,size);
    return g.getImageData(0,0,size,size).data;
  }
  const base=await sample(),center=4*radius*(size+1);
  if(!reach&&base[3]<8)return -1;
  const ns=svg.namespaceURI,doc=svg.ownerDocument;
  const filter=doc.createElementNS(ns,'filter'),flood=doc.createElementNS(ns,'feFlood'),clip=doc.createElementNS(ns,'feComposite');
  let id='moviekit-wave-pick';
  while(svg.querySelector('#'+id))id+='-';
  filter.id=id;flood.setAttribute('flood-color',(base[center]+base[center+1]+base[center+2])>382?'black':'white');
  clip.setAttribute('in2','SourceGraphic');clip.setAttribute('operator','in');
  filter.append(flood,clip);svg.append(filter);
  // Choose the nearest visible stroke pixel first. Test paint order only at
  // that pixel, so a farther line in front cannot steal the selection.
  let winning=-1;
  const offsets=[];
  for(let dy=-radius;dy<=radius;dy++)for(let dx=-radius;dx<=radius;dx++){
    const distance=dx*dx+dy*dy,offset=center+4*(dy*size+dx);
    if(distance<=radius*radius&&base[offset+3]>=8)offsets.push({distance,offset});
  }
  offsets.sort((a,b)=>a.distance-b.distance);
  if(!offsets.length)return -1;
  async function painted(candidates,nearest=false){
    const styles=candidates.map(group=>{
      const node=nodes[group.ordinal],old=node.getAttribute('style');
      if(!reach)node.style.setProperty('filter','url(#'+id+')','important');
      return {node,old};
    });
    function tint(color){
      if(reach)for(const {node} of styles)node.style.setProperty('stroke',color,'important');
      else flood.setAttribute('flood-color',color);
    }
    function changed(p,i){
      const alpha=p[i+3]/255,original=base[i+3]/255;
      return Math.abs(p[i]*alpha-base[i]*original)+Math.abs(p[i+1]*alpha-base[i+1]*original)+
        Math.abs(p[i+2]*alpha-base[i+2]*original)>36;
    }
    const color=flood.getAttribute('flood-color');
    tint(color);const first=await sample();
    const possible=nearest?offsets:[{offset:winning}];
    let match=possible.find(({offset})=>changed(first,offset));
    if(!match||nearest&&match.distance>0){
      tint(color==='white'?'black':'white');const second=await sample();
      match=possible.find(({offset})=>changed(first,offset)||changed(second,offset));
    }
    flood.setAttribute('flood-color',color);
    for(const {node,old} of styles){
      if(old===null)node.removeAttribute('style');else node.setAttribute('style',old);
    }
    if(nearest&&match)winning=match.offset;
    return !!match;
  }
  let candidates=groups;
  if(!await painted(candidates,true))return -1;
  while(candidates.length>1){
    const mid=Math.floor(candidates.length/2),front=candidates.slice(mid);
    candidates=await painted(front)?front:candidates.slice(0,mid);
  }
  return candidates[0].part;
}

let pendingPick=Promise.resolve();
function selectGroupAt(c,x,y,additive) {
  const playhead=token,source=sources.get(c.key);
  if(!source.pickGroup||c.logo?.only||(c.hold&&!source.still))return;
  const box=frameBox(c);
  const u=(x*W-box.x)/box.w,v=(y*H-box.y)/box.h;
  if(u<0||v<0||u>=1||v>=1)return;
  const px=(box.sx+u*box.sw)/mediaWidth(visual),py=(box.sy+v*box.sh)/mediaHeight(visual);
  const time=c.start+position-offset(selected),mode=$('pickMode').value;
  const rect=canvas.getBoundingClientRect();
  const reach={x:W/rect.width*box.sw/box.w/mediaWidth(visual),y:H/rect.height*box.sh/box.h/mediaHeight(visual)};
  const current=()=>token===playhead&&clips[selected]===c&&!busy&&!exporting&&!playing&&!place;
  // Image decoding is asynchronous. Apply rapid taps in their original order.
  pendingPick=pendingPick.then(async()=>{
    if(!current())return;
    const index=await source.pickGroup(time,px,py,mode,reach,c.waterFill);
    if(index<0||!current())return;
    selectMotionPart(source,index,additive);
    if(!$('motionMulti').checked&&matchMedia('(max-width:660px)').matches)$('motionStart').scrollIntoView({block:'nearest'});
    say($('motionMulti').checked?$('pickedNames').textContent:source.parts[index].label+' を選びました。動かす期間を指定できます');
  }).catch(()=>{if(current())say('グループ・部品一覧から対象を選んでください');});
}
