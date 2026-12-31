'use strict';

const waterStrokes=['#75e1d2','#ffc36b','#ff967e'];

function waterPreset(name){
  const light=name==='rgb';
  const colors=light?['#0000ff','#00ff00','#ff0000']:['#539aa5','#26768a','#143747'];
  const opacity=light?[65,54,58]:[56,65,70];
  return colors.map((color,i)=>({color,opacity:name==='none'?0:opacity[i],blend:light?'plus-lighter':'normal'}));
}

function validWaterFill(paint){
  return Array.isArray(paint)&&paint.length===3&&paint.every(p=>
    p&&typeof p.color==='string'&&/^#[0-9a-f]{6}$/i.test(p.color)&&Number.isFinite(p.opacity)&&
    p.opacity>=0&&p.opacity<=100&&['normal','plus-lighter'].includes(p.blend));
}

// The fill follows the sampled stroke, including group motion and weave edits.
// Paint immediately behind each stroke so earlier waves show through its opacity.
function waterLayers(svg){
  const sea=svg.querySelector('g[data-moviekit-swell]');
  if(!sea)return null;
  const paths=Array.from(sea.children).filter(el=>el.localName==='path');
  const strokes=waterStrokes.map(color=>paths.find(p=>p.getAttribute('stroke')?.toLowerCase()===color));
  if(!strokes.every(Boolean))return null;
  const surface=paths.find(p=>p.id==='water-surface');
  if(!surface)return null;
  const vb=svg.viewBox.baseVal;
  const fills=strokes.map(()=>{
    const p=svg.ownerDocument.createElementNS(svg.namespaceURI,'path');
    p.setAttribute('pointer-events','none');p.setAttribute('stroke','none');return p;
  });
  return {
    labels:strokes.map(p=>p.getAttribute('aria-label')||p.id),
    sea:surface.getAttribute('fill')||'#143747',
    clear(){for(const p of fills)p.remove();},
    paint(styles){
      if(!styles)return;
      for(const [i,stroke] of strokes.entries()){
        const p=fills[i],style=styles[i];
        if(style.opacity<=0)continue;
        p.setAttribute('d',stroke.getAttribute('d')+' V'+(vb.y+vb.height)+' H'+vb.x+' Z');
        for(const name of ['transform','clip-path']){
          if(stroke.hasAttribute(name))p.setAttribute(name,stroke.getAttribute(name));else p.removeAttribute(name);
        }
        p.setAttribute('fill',style.color);p.setAttribute('fill-opacity',style.opacity/100);
        p.style.mixBlendMode=style.blend;
        stroke.before(p);
      }
    }
  };
}

let waterControlClip,waterInputEdit;
function waterPanel(c,locked){
  const s=c&&sources.get(c.key),box=$('waterPanel');
  box.hidden=!s?.waterLabels||!!c.logo?.only;
  if(box.hidden){waterControlClip=null;return;}
  if(waterControlClip!==c){
    waterControlClip=c;waterInputEdit=null;
    const index=$('waterLine').selectedIndex;
    $('waterLine').replaceChildren(...s.waterLabels.map((label,i)=>new Option(label+'（'+['水色','金色','珊瑚色'][i]+'）',i)));
    $('waterLine').selectedIndex=Math.max(0,index);
  }
  const paint=c.waterFill||waterPreset('none'),style=paint[$('waterLine').selectedIndex];
  $('waterColor').value=style.color;$('waterOpacity').value=style.opacity;
  $('waterAmount').value=style.opacity+'%';$('waterBlend').value=style.blend;
  for(const b of box.querySelectorAll('[data-preset]')){
    const preset=b.dataset.preset;
    const active=preset==='none'?paint.every(s=>s.opacity===0):JSON.stringify(paint)===JSON.stringify(waterPreset(preset));
    b.setAttribute('aria-pressed',String(active));
  }
  $('waterControls').disabled=locked;
}

function focusWaterLine(source,label){
  const i=source?.waterLabels?.indexOf(label)??-1;
  if(i<0||source!==sources.get(clips[selected]?.key))return;
  $('waterLine').value=String(i);waterInputEdit=null;
  waterPanel(clips[selected],busy||playing||exporting);
}

let waterFrame;
function changeWaterFill(paint,gesture){
  const c=clips[selected];
  if(!c||busy||playing||exporting||!sources.get(c.key).waterLabels)return;
  if(JSON.stringify(c.waterFill||waterPreset('none'))===JSON.stringify(paint))return;
  if(!gesture||waterInputEdit!==gesture){remember();waterInputEdit=gesture;}
  c.waterFill=paint;waterPanel(c,false);$('undo').disabled=false;
  // A dragged slider can issue several events before the next display frame.
  const id=++token;
  cancelAnimationFrame(waterFrame);
  waterFrame=requestAnimationFrame(async()=>{
    if(id!==token)return;
    try{if(await prepare(c,position-offset(selected),id))draw(c);}
    catch(error){if(id===token)say(error.message);}
  });
}

function bindWaterFill(){
  const box=$('waterPanel');
  for(const b of box.querySelectorAll('[data-preset]')){
    b.onclick=()=>{changeWaterFill(waterPreset(b.dataset.preset),null);timeline();};
  }
  $('waterLine').onchange=()=>{waterInputEdit=null;waterPanel(clips[selected],false);};
  function edit(field,value,gesture){
    const paint=(clips[selected].waterFill||waterPreset('none')).slice();
    const i=$('waterLine').selectedIndex;
    paint[i]={...paint[i],[field]:value};
    changeWaterFill(paint,gesture);
  }
  $('waterColor').oninput=e=>edit('color',e.target.value,e.target);
  $('waterOpacity').oninput=e=>edit('opacity',e.target.valueAsNumber,e.target);
  $('waterBlend').onchange=e=>{edit('blend',e.target.value,null);timeline();};
  $('sameSeaColor').onclick=()=>{edit('color',sources.get(clips[selected].key).seaColor,null);timeline();};
  for(const id of ['waterColor','waterOpacity']){
    $(id).onchange=$(id).onblur=()=>{if(waterInputEdit){waterInputEdit=null;timeline();}};
  }
}

const waterThumbnails=new WeakMap();
function showWaterThumbnail(button,source,paint){
  if(!source.waterLabels||!paint?.some(p=>p.opacity>0))return;
  let cache=waterThumbnails.get(source);
  if(!cache){cache=new Map();waterThumbnails.set(source,cache);}
  const key=JSON.stringify(paint);
  if(!cache.has(key)){
    if(cache.size>=6)cache.delete(cache.keys().next().value);
    const loading=source.frame(0,null,paint).then(thumbOf);
    cache.set(key,loading);
    loading.catch(()=>{if(cache.get(key)===loading)cache.delete(key);});
  }
  cache.get(key).then(url=>{button.style.backgroundImage='url("'+url+'")';},()=>{});
}
