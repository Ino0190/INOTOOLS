'use strict';

// Keep artwork inside image decoders. The imported SVG never becomes part of the editor DOM.
function artType(file) {
  if (/\.svg$/i.test(file.name)||file.type==='image/svg+xml') return 'svg';
  if (/\.(png|jpe?g|webp)$/i.test(file.name)) return 'image';
  return '';
}
async function imageFrom(blob) {
  const url=URL.createObjectURL(blob);
  const image=new Image();
  try { image.src=url; await image.decode(); return image; }
  finally { URL.revokeObjectURL(url); }
}
const mediaWidth=image=>image.videoWidth||image.naturalWidth||image.width;
const mediaHeight=image=>image.videoHeight||image.naturalHeight||image.height;
function thumbOf(image) {
  const c=document.createElement('canvas');
  c.width=144;c.height=Math.max(18,Math.min(160,Math.round(144*mediaHeight(image)/mediaWidth(image))));
  c.getContext('2d').drawImage(image,0,0,c.width,c.height);
  return c.toDataURL('image/png');
}
function svgDocument(xml,keepMetadata=false) {
  const doc=new DOMParser().parseFromString(xml,'image/svg+xml');
  const svg=doc.documentElement;
  if (svg.localName!=='svg'||svg.namespaceURI!=='http://www.w3.org/2000/svg'||doc.querySelector('parsererror')) throw Error('SVGを読み込めません');
  if(!keepMetadata)svg.querySelectorAll('metadata').forEach(n=>n.remove());
  const vb=svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (vb?.length===4 && vb[2]>0 && vb[3]>0) {
    const width=svg.getAttribute('width'),height=svg.getAttribute('height');
    if (!width||!height||width.includes('%')||height.includes('%')){
      svg.setAttribute('width',vb[2]);svg.setAttribute('height',vb[3]);
    }
  }
  return svg;
}
const numericPart=/[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g;
function rgb(value) {
  const c=document.createElement('canvas').getContext('2d');
  c.fillStyle=value;c.fillRect(0,0,1,1);
  return Array.from(c.getImageData(0,0,1,1).data).slice(0,3);
}
function svgTrack(a) {
  const name=a.getAttribute('attributeName'),values=(a.getAttribute('values')||'').split(';');
  const dur=/^([\d.]+)(ms|s)$/.exec(a.getAttribute('dur')||'');
  const translate=a.localName==='animateTransform';
  const supported=translate?name==='transform' && a.getAttribute('type')==='translate' &&
    Array.from(a.parentElement.children).filter(n=>n.localName==='animateTransform').length===1 &&
    values.every(v=>/^\s*[-+]?(?:\d+\.?\d*|\.\d+)(?:[ ,]+[-+]?(?:\d+\.?\d*|\.\d+))?\s*$/.test(v)) &&
    ['replace','sum'].includes(a.getAttribute('additive')||'replace') && a.getAttribute('repeatCount')==='indefinite':
    ['visibility','d','fill','stroke','stroke-width','y','height'].includes(name);
  if (!dur||!(Number(dur[1])>0)||values.length<2||!supported
      ||!['','0','0s'].includes(a.getAttribute('begin')||'')||!['linear','discrete'].includes(a.getAttribute('calcMode')||'linear'))
    throw Error('このSVGの動きは未対応です。コマごとのSVGまたはPNGで追加してください');
  const seconds=Number(dur[1])/(dur[2]==='ms'?1000:1);
  const discrete=a.getAttribute('calcMode')==='discrete'||name==='visibility';
  const stops=a.hasAttribute('keyTimes')?a.getAttribute('keyTimes').split(';').map(Number):
    values.map((v,i)=>i/(discrete?values.length:values.length-1));
  if(stops.length!==values.length||stops.some((n,i)=>!Number.isFinite(n)||n<0||n>1||(i&&n<stops[i-1])))throw Error('SVGのコマ時刻を読み込めません');
  if(translate)for(let i=0;i<values.length;i++){
    const [x,y=0]=values[i].trim().split(/[ ,]+/).map(Number);
    values[i]=x+' '+y;
  }
  const numbers=values.map(v=>(v.match(numericPart)||[]).map(Number));
  const colors=['fill','stroke'].includes(name)?values.map(v=>v==='none'?null:rgb(v)):null;
  const parent=a.parentElement;
  const base=translate && a.getAttribute('additive')==='sum'?(parent.getAttribute(name)||''):'';
  a.remove();
  return {seconds,apply(t){
    const phase=(t%seconds)/seconds;
    let i=0;while(i+1<stops.length && stops[i+1]<=phase)i++;
    const j=Math.min(i+1,values.length-1);
    let value=values[i];
    if(!discrete&&i!==j&&phase>stops[i]){
      const u=(phase-stops[i])/(stops[j]-stops[i]);
      if(colors){
        if(colors[i]&&colors[j])value='rgb('+colors[i].map((n,k)=>Math.round(n+(colors[j][k]-n)*u)).join(',')+')';
        else if(u>=.5)value=values[j];
      }else if(numbers[i].length===numbers[j].length){
        let k=0;value=value.replace(numericPart,()=>{const v=numbers[i][k]+(numbers[j][k]-numbers[i][k])*u;k++;return +v.toFixed(4);});
      }
    }
    parent.setAttribute(name,translate?(base+' translate('+value+')').trim():value);
  }};
}
function artworkFrameIndex(t,seconds,count) {
  return clamp(Math.floor(t/seconds*count+1e-8),0,count-1);
}
function framesSource(info, count, seconds, loadFrame) {
  const cache=new Map();
  return {...info,seconds,
    frame(t,view,paint){
      const index=artworkFrameIndex(t,seconds,count);
      const key=paint?index+'/'+JSON.stringify(paint):index;
      if(!cache.has(key)){
        if(cache.size>=3)cache.delete(cache.keys().next().value);
        const loading=loadFrame(index,paint).catch(error=>{if(cache.get(key)===loading)cache.delete(key);throw error;});
        cache.set(key,loading);
      }
      return cache.get(key);
    }};
}
// Recover the same family for projects saved before revisions carried an origin.
// Compare the original geometry, colors and group structure, including saved wave poses.
async function motionFamily(svg,file,key) {
  const saved=svg.getAttribute('data-moviekit-family');
  if(saved)return saved;
  if(!globalThis.crypto?.subtle)return key;
  const copy=svg.cloneNode(true);
  const edited=copy.querySelector('[data-moviekit-motion],[data-moviekit-wave-mode]');
  const name=edited?file.name.replace(/-motion(?: \(\d+\))?\.svg$/i,'.svg'):file.name;
  copy.removeAttribute('data-moviekit-duration');
  copy.querySelectorAll('animateTransform[data-moviekit-motion]').forEach(n=>n.remove());
  copy.querySelectorAll('[data-moviekit-wave-mode]').forEach(g=>{
    g.removeAttribute('data-moviekit-wave-mode');g.removeAttribute('data-moviekit-wave-strength');
  });
  copy.querySelectorAll('animate[attributeName="d"]').forEach(a=>{
    const path=a.parentElement,original=path.querySelector(':scope > metadata[data-moviekit-wave-source]');
    if(original){a.setAttribute('values',original.textContent);path.setAttribute('d',original.textContent.split(';',1)[0]);}
    a.removeAttribute('dur');
  });
  copy.querySelectorAll('metadata[data-moviekit-wave-source]').forEach(n=>n.remove());
  const xml=new XMLSerializer().serializeToString(copy);
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(xml));
  return name+'/'+Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}

async function inspectArt(file,key) {
  const info={key,name:file.name,originals:[file]};
  let s;
  if(artType(file)==='svg'){
    const svg=svgDocument(await file.text(),true);
    info.motionFamily=await motionFamily(svg,file,key);
    info.maker=svg.hasAttribute('data-sketchroll')?'SketchKit':'BezierKit';
    if(svg.querySelector('animateMotion,set'))throw Error('このアニメSVGはコマごとのSVGまたはPNGで追加してください');
    // BezierKit and CadKit export one top-level group per frame at equal intervals.
    // Serialize only the visible group, including the original root styles and definitions.
    const groups=Array.from(svg.children).filter(n=>n.hasAttribute('data-frame-index'));
    const kitFrames=svg.getAttribute('data-cadkit-animation')==='1' && groups.length &&
      groups.every((g,i)=>Number(g.getAttribute('data-frame-index'))===i &&
        g.querySelector(':scope > animate[attributeName="visibility"]'));
    if(kitFrames){
      svg.querySelectorAll('metadata').forEach(n=>n.remove());
      const seconds=svgTrack(groups[0].querySelector(':scope > animate')).seconds;
      const slots=groups.map(g=>{
        g.querySelector(':scope > animate')?.remove();g.setAttribute('visibility','visible');
        const marker=document.createComment('frame');g.replaceWith(marker);return marker;
      });
      const source=framesSource(info,groups.length,seconds,async i=>{
        slots[i].before(groups[i]);
        let xml;
        try{xml=new XMLSerializer().serializeToString(svg);}finally{groups[i].remove();}
        return imageFrom(new Blob([xml],{type:'image/svg+xml'}));
      });
      source.thumb=thumbOf(await source.frame(0));return source;
    }
    const parts=svgParts(svg);
    const stacks=curveStacks(parts);
    info.parts=parts.map((el,i)=>({...describePart(el,i),weave:stacks.get(el)?.settings,
      weaveEdited:el.hasAttribute('data-moviekit-weave')}));
    svg.querySelectorAll('metadata').forEach(n=>n.remove());
    const groupsToPick=[],leavesToPick=[],curvesToPick=[],indices=new Map(parts.map((el,i)=>[el,i]));
    const ordinals=new Map(Array.from(svg.querySelectorAll(Object.keys(svgPartNames).join(',')),(el,i)=>[el,i]));
    info.parts.forEach((part,i)=>{
      const el=parts[i];part.kind=el.getAttribute('data-moviekit-shape')||el.localName;part.isGroup=el.localName==='g';part.groups=[];
      for(let parent=el.parentElement;parent;parent=parent.parentElement){
        if(parent.localName==='g' && indices.has(parent))part.groups.unshift(indices.get(parent));
      }
      const hit={part:i,ordinal:ordinals.get(el)};
      if(part.isGroup||!part.groups.length)groupsToPick.push(hit);
      if(!part.isGroup)leavesToPick.push(hit);
      if(!part.isGroup&&part.weave)curvesToPick.push(hit);
    });
    const tracks=Array.from(svg.querySelectorAll('animate,animateTransform'),svgTrack);
    const durationHint=Number(svg.getAttribute('data-moviekit-duration'));
    const seconds=tracks.length?(durationHint>0&&durationHint<=3600?durationHint:Math.max(...tracks.map(t=>t.seconds))):3;
    if(!Number.isFinite(seconds))throw Error('SVGの時間を読み込めません');
    const count=tracks.length?Math.max(2,Math.ceil(seconds*30)):1;
    const sampleFrame=i=>tracks.forEach(track=>track.apply(i/count*seconds));
    const layers=waterLayers(svg);
    if(groupsToPick.length)info.pickGroup=(time,x,y,mode,reach,paint)=>{
      sampleFrame(artworkFrameIndex(time,seconds,count));
      const frame=svg.cloneNode(true),nodes=frame.querySelectorAll(Object.keys(svgPartNames).join(','));
      if(layers&&paint)waterLayers(frame).paint(paint);
      return pickSvgGroup(frame,mode==='curve'?curvesToPick:mode==='part'?leavesToPick:groupsToPick,x,y,mode==='curve'?reach:null,nodes);
    };
    if(layers){info.waterLabels=layers.labels;info.seaColor=layers.sea;}
    s=framesSource({...info,still:!tracks.length},count,seconds,async (i,paint)=>{
      sampleFrame(i);
      let xml;
      try{layers?.paint(paint);xml=new XMLSerializer().serializeToString(svg);}
      finally{layers?.clear();}
      return imageFrom(new Blob([xml],{type:'image/svg+xml'}));
    });
  }else s=framesSource({...info,still:true},1,3,()=>imageFrom(file));
  s.thumb=thumbOf(await s.frame(0));return s;
}
function sequenceKey(files){return 'sequence/'+JSON.stringify(files.map(sourceKey));}
async function inspectSequence(files) {
  const fps=8;
  const s=framesSource({key:sequenceKey(files),name:files[0].name+' ほか（'+files.length+'コマ）',originals:files,sequence:true},
    files.length,files.length/fps,async i=>imageFrom(files[i]));
  s.thumb=thumbOf(await s.frame(0));return s;
}
function groupInputs(files) {
  const numbered=files.filter(f=>/^frame\d+\.(svg|png|jpe?g)$/i.test(f.name));
  if(numbered.length<2)return Array.from(files);
  const order=new Set(numbered);
  numbered.sort((a,b)=>a.name.localeCompare(b.name,'en',{numeric:true}));
  const result=[];
  for(const f of files){
    if(!order.has(f))result.push(f);
    else if(!result.includes(numbered))result.push(numbered);
  }
  return result;
}
