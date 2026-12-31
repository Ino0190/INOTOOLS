'use strict';

const svgPartNames={g:'グループ',path:'パス',line:'直線',polyline:'折れ線',polygon:'多角形',rect:'長方形',circle:'円',ellipse:'楕円',text:'文字',image:'画像',use:'シンボル'};
function svgParts(svg) {
  return Array.from(svg.querySelectorAll(Object.keys(svgPartNames).join(','))).filter(el=>
    !el.closest('defs,clipPath,mask,marker,pattern,symbol,filter,metadata,foreignObject') &&
    !Array.from(el.children).some(n=>n.localName==='animateTransform'&&!n.hasAttribute('data-moviekit-motion')));
}
function describePart(el,i) {
  const motion=el.querySelector(':scope > animateTransform[data-moviekit-motion]');
  const label=el.getAttribute('aria-label')||el.querySelector(':scope > title')?.textContent||el.id||
    (el.localName==='text'&&el.textContent.trim().slice(0,32))||svgPartNames[el.getAttribute('data-moviekit-shape')||el.localName]+' '+(i+1);
  return {label,swell:el.hasAttribute('data-moviekit-swell'),waveEdited:el.hasAttribute('data-moviekit-wave-mode'),wave:waveSettings(el),effect:motion?.getAttribute('data-moviekit-motion'),period:parseFloat(motion?.getAttribute('dur'))};
}
let listedSource, pinnedSource;
let preferredPickMode='curve';
let pickedParts=[];
function motionIndices(){
  if(!listedSource?.parts?.length)return [];
  return $('motionMulti').checked?pickedParts.slice():[Number($('svgPart').value)];
}
function toggleTarget(index){
  const parts=listedSource.parts;
  if(pickedParts.includes(index))pickedParts=pickedParts.filter(i=>i!==index);
  else{
    // The most recent choice wins when a group and its descendant overlap.
    pickedParts=pickedParts.filter(i=>!parts[i].groups.includes(index)&&!parts[index].groups.includes(i));
    pickedParts.push(index);
  }
}
function checkSelection(){
  const multi=$('motionMulti').checked;
  $('groupLabel').textContent=multi?'部品一覧の範囲':'グループ';
  $('singlePart').hidden=multi;$('multiTargets').hidden=!multi;
  for(const box of $('partChecks').querySelectorAll('input'))box.checked=pickedParts.includes(Number(box.value));
  $('pickedNames').textContent=pickedParts.length?'選択中　'+pickedParts.map(i=>listedSource.parts[i].label).join('・'):'動かす対象を選んでください';
  $('clearPicked').disabled=!pickedParts.length||busy||playing||exporting;
}
function listPartChecks(){
  const labels=[];
  if($('motionMulti').checked){
    for(const option of $('svgPart').options){
      const box=document.createElement('input'),label=document.createElement('label');
      box.type='checkbox';box.value=option.value;
      label.append(box,document.createTextNode(option.textContent));labels.push(label);
    }
  }
  $('partChecks').replaceChildren(...labels);checkSelection();
}
function selectMotionPart(source,index,additive){
  const same=source.motionFamily===listedSource?.motionFamily;
  if(additive&&!$('motionMulti').checked){
    pickedParts=same?motionIndices():[];
    $('motionMulti').checked=true;
  }
  if(!same)pickedParts=[];
  pinnedSource=source;
  const item=source.parts[index],group=item.isGroup?index:item.groups.at(-1)??-1;
  listMotionGroups(source,group,index);
  if($('motionMulti').checked){toggleTarget(index);checkSelection();showPartSettings();}
  $('partPanel').open=true;panel();
  focusWaterLine(source,item.label);
}
function bindMultiMotion(){
  $('motionMulti').onchange=()=>{
    const enable=$('motionMulti').checked;
    if(enable)pickedParts=[Number($('svgPart').value)];
    const last=pickedParts.at(-1);
    if(!enable&&last!==undefined){
      const part=listedSource.parts[last];
      listMotionGroups(listedSource,part.isGroup?last:part.groups.at(-1)??-1,last);
    }else{listPartChecks();showPartSettings();}
    panel();
  };
  $('partChecks').onchange=e=>{
    if(e.target.type!=='checkbox')return;
    pinnedSource=listedSource;toggleTarget(Number(e.target.value));
    checkSelection();showPartSettings();panel();
  };
  $('clearPicked').onclick=()=>{pickedParts=[];checkSelection();showPartSettings();panel();};
  $('partPanel').ontoggle=()=>panel();
  $('motionSchedule').ontoggle=()=>{if($('motionSchedule').open)renderMotionSchedule();};
}
const authoredBySource=new WeakMap();
function sourceMotions(source){
  if(!source?.parts)return [];
  if(!authoredBySource.has(source)){
    const actions=[];
    function add(index,effect,period,wave){
      let action=actions.find(a=>a.effect===effect&&a.period===period&&a.mode===wave?.mode&&a.strength===wave?.strength&&
        a.parts.every(i=>!source.parts[i].groups.includes(index)&&!source.parts[index].groups.includes(i)));
      if(!action){action={effect,period,mode:wave?.mode,strength:wave?.strength,parts:[]};actions.push(action);}
      action.parts.push(index);
    }
    source.parts.forEach((p,i)=>{
      if(p.effect)add(i,p.effect,p.period);
      if(p.weaveEdited&&p.weave)add(i,'weave',p.weave.period,p.weave);
      if(p.waveEdited&&p.wave)add(i,'wave',p.wave.period,p.wave);
    });
    authoredBySource.set(source,actions);
  }
  return authoredBySource.get(source);
}
function motionLabel(source,action){
  const names=action.parts.map(i=>source.parts[i].label).join('・');
  const motion=action.effect==='weave'?'波線の追い越し・'+action.strength+'%':action.effect==='wave'?(action.mode==='cross'?'入れ違い揺れ':'並行揺れ')+'・'+action.strength+'%':
    action.effect==='sway'?'左右に揺れる':'上下に弾む';
  return names+'（'+motion+'・'+action.period+'秒周期）';
}
function openMotionSpan(span,action){
  if(busy||playing||exporting)return;
  const source=span.source;
  marks={start:span.start,end:span.end};pinnedSource=action?source:null;
  if(action){
    $('partPanel').open=true;
    const first=action.parts[0],part=source.parts[first];
    const group=action.parts.length>1?-1:part.isGroup?first:part.groups.at(-1)??-1;
    $('motionMulti').checked=action.parts.length>1;
    listMotionGroups(source,group,first);
    pickedParts=action.parts.slice();listPartChecks();showPartSettings();
    $('svgEffect').value=action.effect;showEffectSettings();$('svgPeriod').value=action.period;
    if(action.effect==='wave'||action.effect==='weave'){
      if(action.effect==='wave')$('waveMode').value=action.mode;
      $('waveStrength').value=action.strength;$('waveAmount').value=action.strength+'%';
    }
  }
  seek(span.start);
}
function renderMotionSchedule(){
  if(!$('motionSchedule').open)return;
  const spans=[];let start=0;
  for(const c of clips){
    const end=start+duration(c),source=sources.get(c.key);
    const actions=(!c.hold&&!c.logo?.only)?sourceMotions(source):[];
    if(actions.length){
      const last=spans.at(-1),signature=JSON.stringify(actions);
      if(last&&last.end===start&&last.signature===signature&&last.source.motionFamily===source.motionFamily)last.end=end;
      else spans.push({start,end,actions,source,signature});
    }
    start=end;
  }
  function button(text,span,action){
    const b=document.createElement('button');b.textContent=text;b.disabled=busy||playing||exporting;
    b.title=action?'対象と期間を選んで編集':'この期間を選択';
    b.onclick=()=>openMotionSpan(span,action);return b;
  }
  const items=spans.map(span=>{
    const li=document.createElement('li');
    li.append(button(preciseTime(span.start)+' ～ '+preciseTime(span.end),span));
    for(const action of span.actions)li.append(button(motionLabel(span.source,action),span,action));
    return li;
  });
  $('motionRows').replaceChildren(...items);
  $('noMotionRows').hidden=!!items.length;
}
function listGroupParts(source,group,index=group) {
  const parts=source?.parts||[], options=[];
  parts.forEach((part,i)=>{
    if(group>=0 && i!==group && !part.groups.includes(group))return;
    options.push(new Option(i===group?'グループ全体（'+part.label+'）':part.label,String(i)));
  });
  $('svgPart').replaceChildren(...options);
  if(index>=0)$('svgPart').value=String(index);
  listPartChecks();
  if(!$('motionMulti').checked)showPartSettings();
}
function listMotionGroups(source,group,index) {
  if(source?.motionFamily!==listedSource?.motionFamily)pickedParts=[];
  else pickedParts=pickedParts.filter(i=>source?.parts?.[i]);
  listedSource=source;
  const options=[new Option('部品一覧から選ぶ','-1')];
  (source?.parts||[]).forEach((part,i)=>{
    if(part.isGroup)options.push(new Option([...part.groups.map(k=>source.parts[k].label),part.label].join(' / '),String(i)));
  });
  $('svgGroup').replaceChildren(...options);
  $('svgGroup').value=String(group);
  listGroupParts(source,group,index);
  if($('motionMulti').checked)showPartSettings();
}
function chosenPart() {
  return listedSource?.parts?.[Number($('svgPart').value)];
}
function showPartSettings() {
  const parts=motionIndices().map(i=>listedSource.parts[i]);
  const curves=parts.length>0&&parts.every(part=>part.weave);
  $('weaveEffect').hidden=!curves;$('weaveEffect').disabled=!curves;
  const waves=parts.length>0&&parts.every(part=>part.wave);
  $('waveEffect').hidden=!waves;$('waveEffect').disabled=!waves;
  const first=parts[0],mixed=parts.some(part=>part.effect!==first.effect || (part.effect && part.period!==first.period));
  const mixedWaves=waves&&parts.some(p=>p.wave.period!==first.wave.period||p.wave.mode!==first.wave.mode||p.wave.strength!==first.wave.strength);
  const shared=mixed?'':first?.effect|| (waves?(mixedWaves?'':'wave'):'bounce');
  if(parts.length===1&&first.swell&&waves)$('svgEffect').value='wave';
  else if(curves){
    const mixedCurves=parts.some(p=>p.weave.period!==first.weave.period||p.weave.strength!==first.weave.strength);
    $('svgEffect').value=mixedCurves?'':'weave';
  }else $('svgEffect').value=waves&&parts.length===1?'wave':shared;
  showEffectSettings();
}
function showEffectSettings() {
  const part=listedSource?.parts?.[motionIndices()[0]];
  const effect=$('svgEffect').value;
  const wave=effect==='weave'?part?.weave:effect==='wave'&&part?.wave;
  $('waveModeField').hidden=effect!=='wave';$('amplitudeLabel').textContent=effect==='weave'?'曲げ幅（−で反転）':'揺れ幅';
  $('waveStrength').min=effect==='weave'?-150:0;
  $('waveSettings').hidden=!wave;
  $('svgPeriod').value=wave?wave.period:Number.isFinite(part?.period)?part.period:2;
  if(wave){
    if(effect==='wave')$('waveMode').value=wave.mode;
    $('waveStrength').value=wave.strength;
    $('waveAmount').value=wave.strength+'%';
  }
}
function motionIntervals(range,source,indices) {
  const result=[];
  if(!source||!range||!indices.length)return result;
  let at=0;
  for(const [i,c] of clips.entries()){
    const size=duration(c),s=sources.get(c.key);
    const left=range.start-at<=TIME_EPS?0:range.start-at;
    const right=at+size-range.end<=TIME_EPS?size:range.end-at;
    if(right-left>TIME_EPS && !c.logo?.only && (!c.hold||s.still) && source.motionFamily===s.motionFamily &&
       indices.every(i=>{
         const part=s.parts?.[i],target=source.parts[i];
         return part && target && part.label===target.label && part.kind===target.kind && (part.wave||$('svgEffect').value!=='wave') && (part.weave||$('svgEffect').value!=='weave');
       })){
      result.push({i,c,s,left,right,at});
    }
    at+=size;
    if(at>=range.end)break;
  }
  return result;
}
function motionPanel(c,locked) {
  const current=c&&!c.logo?.only&&(!c.hold||sources.get(c.key).still)?sources.get(c.key):null;
  const marked=marks.start!==null||marks.end!==null;
  if(!marked || !$('partPanel').open || !clips.some(clip=>sources.get(clip.key)===pinnedSource))pinnedSource=null;
  const s=pinnedSource||current;
  if(!pinnedSource && $('partPanel').open && current?.parts?.length)pinnedSource=current;
  $('partPanel').hidden=!s?.parts?.length;
  if(listedSource!==s){
    const curves=s?.parts?.some(p=>!p.isGroup&&p.weave);
    $('curvePick').disabled=!curves;
    $('pickMode').value=preferredPickMode==='curve'&&!curves?'group':preferredPickMode;
    const edited=s?.parts?.findIndex(part=>part.weaveEdited)??-1;
    const swell=s?.parts?.findIndex(part=>part.swell&&part.wave)??-1;
    const first=swell>=0?swell:edited>=0?edited:s?.parts?.findIndex(part=>part.isGroup&&(part.weave||part.wave))??-1;
    const firstGroup=first<0?-1:s.parts[first].isGroup?first:s.parts[first].groups.at(-1)??-1;
    const index=Number($('svgPart').value),group=Number($('svgGroup').value);
    if(s?.motionFamily && s.motionFamily===listedSource?.motionFamily && chosenPart()?.label===s.parts[index]?.label){
      listMotionGroups(s,group,index);
    }else listMotionGroups(s,firstGroup,first);
  }
  const preview=$('previewPicked');
  preview.hidden=locked||!$('motionMulti').checked||!s?.parts?.length||!$('partPanel').open;
  if(!preview.hidden){
    const names=pickedParts.map(i=>s.parts[i].label);
    preview.textContent=names.length?'選択中　'+names.slice(0,3).join('・')+(names.length>3?' ほか'+(names.length-3)+'個':''):'選択中　0個';
    preview.title=names.join('・');
  }
  if(!s?.parts?.length)return;
  const range=editRange(),values=marked?marks:range;
  for(const [id,key] of [['motionStart','start'],['motionEnd','end']]){
    const input=$(id);input.max=length();
    if(document.activeElement!==input)input.value=values?.[key]==null?'':Number(values[key].toFixed(3));
  }
  const indices=motionIndices(),intervals=motionIntervals(range,s,indices);
  const label=indices.length===1?s.parts[indices[0]].label:indices.length+'個の対象';
  $('motionTarget').textContent=!indices.length?'対象が選ばれていません':!range?'開始と終了を指定してください':
    !intervals.length?'この期間に対象の素材がありません':
    label+(s===current?'':'（'+s.name+'）')+' · '+preciseTime(range.start)+' ～ '+preciseTime(range.end)+' · 対象 '+intervals.length+'クリップ';
  for(const id of ['svgGroup','svgPart','svgEffect','svgPeriod','waveMode','waveStrength','motionStart','motionEnd','motionReset'])$(id).disabled=locked;
  for(const id of ['pickMode','motionMulti','partChecks'])$(id).disabled=locked;
  $('clearPicked').disabled=locked||!pickedParts.length;
  $('partApply').disabled=locked||!intervals.length||!$('svgEffect').value;
  $('motionPlay').textContent=playing?'再生を停止':'期間を再生';
  $('motionPlay').disabled=busy||exporting||!range;
}
function savedMotionSelection() {
  const range=$('motionMulti').checked?editRange():markedRange();
  if(!range||!listedSource||!$('partPanel').open||$('partPanel').hidden)return;
  const part=Number($('svgPart').value),group=Number($('svgGroup').value);
  const indices=motionIndices(),hits=motionIntervals(range,listedSource,indices);
  const anchor=hits.find(hit=>hit.s===listedSource)||hits[0];
  if(anchor)return {clip:anchor.i,group,part,start:range.start,end:range.end,parts:$('motionMulti').checked?indices:undefined,effect:$('svgEffect').value};
}
function restoreMotionSelection(state) {
  listedSource=null;pinnedSource=null;pickedParts=[];$('motionMulti').checked=false;
  if(!state||!Number.isInteger(state.clip)||!Number.isInteger(state.group)||!Number.isInteger(state.part)||
      !Number.isFinite(state.start)||!Number.isFinite(state.end)||state.start<0||
      state.end-state.start<=TIME_EPS||state.end>length()+TIME_EPS)return 0;
  const c=clips[state.clip],s=c&&sources.get(c.key),part=s?.parts?.[state.part];
  if(!part||c.logo?.only||(c.hold&&!s.still))return 0;
  if(state.group!==-1 && (!s.parts[state.group]?.isGroup ||
      (state.group!==state.part && !part.groups.includes(state.group))))return 0;
  marks={start:state.start,end:Math.min(state.end,length())};
  pinnedSource=s;$('partPanel').open=true;
  listMotionGroups(s,state.group,state.part);
  if(Array.isArray(state.parts)&&state.parts.length&&state.parts.every(i=>Number.isInteger(i)&&s.parts[i])){
    $('motionMulti').checked=true;
    for(const i of new Set(state.parts))toggleTarget(i);
    listPartChecks();showPartSettings();
  }
  if(['sway','bounce'].includes(state.effect)||(state.effect==='wave'&&!$('waveEffect').disabled)||(state.effect==='weave'&&!$('weaveEffect').disabled)){
    $('svgEffect').value=state.effect;showEffectSettings();
  }
  return marks.start;
}
function bindMotionSelection() {
  bindMultiMotion();
  $('pickMode').onchange=()=>{preferredPickMode=$('pickMode').value;};
  $('svgGroup').onchange=()=>{
    pinnedSource=listedSource;
    listGroupParts(listedSource,Number($('svgGroup').value));panel();
  };
  $('svgPart').onchange=()=>{
    pinnedSource=listedSource;showPartSettings();panel();focusWaterLine(listedSource,chosenPart()?.label);
  };
  $('svgEffect').onchange=()=>{showEffectSettings();panel();};
  for(const [id,key] of [['motionStart','start'],['motionEnd','end']]){
    $(id).oninput=()=>{
      const value=$(id).valueAsNumber;
      const range=editRange();
      if(marks.start===null && marks.end===null && range)marks={...range};
      pinnedSource=listedSource;
      marks[key]=Number.isFinite(value)&&value>=0&&value<=length()?value:null;
      if(marks.start===null && marks.end===null){
        if(key==='start')marks.end=offset(selected)+duration(clips[selected]);else marks.start=offset(selected);
      }
      panel();
    };
    $(id).onblur=()=>panel();
  }
  $('motionPlay').onclick=async()=>{
    if(playing){stop();refresh();return;}
    const range=editRange();if(!range || busy || exporting)return;
    try{if(audioContext)await audioContext.resume();await run(range.start,null,range.end);}
    catch(error){say(error.message);}
  };
  $('motionReset').onclick=()=>{marks={start:null,end:null};panel();};
}
function setPartTranslation(svg,target,effect,period) {
  const vb=svg.viewBox.baseVal;
  const extent=vb.width&&vb.height?Math.min(vb.width,vb.height):Math.min(parseFloat(svg.getAttribute('width'))||300,parseFloat(svg.getAttribute('height'))||150);
  const distance=Math.max(.01,extent*.048);
  let animation=target.querySelector(':scope > animateTransform[data-moviekit-motion]');
  if(!animation) {
    animation=svg.ownerDocument.createElementNS(svg.namespaceURI,'animateTransform');
    target.appendChild(animation);
  }
  animation.setAttribute('data-moviekit-motion',effect);
  animation.setAttribute('attributeName','transform');
  animation.setAttribute('type','translate');
  animation.setAttribute('additive','sum');
  animation.setAttribute('repeatCount','indefinite');
  animation.setAttribute('dur',period+'s');
  animation.setAttribute('values',Array.from({length:25},(_,i)=>{
    const t=(i%24)/24,angle=Math.PI*t;
    const amount=effect==='sway'?distance*Math.sin(2*angle):-distance*Math.abs(Math.sin(angle*2))*(t<.5?1:.55);
    const value=Number(amount.toFixed(3));
    return effect==='sway'?value+' 0':'0 '+value;
  }).join(';'));
}
async function motionRevision(source,indices,settings,seconds,reserved) {
  const original=source.originals[0];
  const svg=svgDocument(await original.text(),true);
  const parts=svgParts(svg);
  if(settings.effect==='weave')weaveCurves(parts,indices.map(i=>parts[i]),settings.strength,settings.period);
  else for(const i of indices){
    if(settings.effect==='wave')setWaveMotion(parts[i],settings.mode,settings.strength,settings.period);
    else setPartTranslation(svg,parts[i],settings.effect,settings.period);
  }
  svg.setAttribute('data-moviekit-duration',seconds);
  svg.setAttribute('data-moviekit-family',source.motionFamily);
  const xml=new XMLSerializer().serializeToString(svg);
  const name=original.name.replace(/(?:-motion(?: \(\d+\))?)?\.svg$/i,'')+'-motion.svg';
  const file=uniqueMaterial(new File([xml],name,{type:'image/svg+xml'}),reserved);
  return inspectInput(file);
}
async function applyPartMotion() {
  if(busy||playing||exporting)return;
  const source=listedSource,index=Number($('svgPart').value),group=Number($('svgGroup').value);
  const indices=motionIndices(),range=editRange(),intervals=motionIntervals(range,source,indices);
  if(!intervals.length||!$('svgEffect').value)return;
  const settings={effect:$('svgEffect').value,mode:$('waveMode').value,strength:$('waveStrength').valueAsNumber,period:$('svgPeriod').valueAsNumber};
  if(!Number.isFinite(settings.period)||settings.period<.25||settings.period>15){say('1周期を0.25〜15秒で指定してください');$('svgPeriod').focus();return;}
  stop();busy=true;refresh();
  try{
    const secondsBySource=new Map();
    for(const {s,c} of intervals)secondsBySource.set(s,s.still?Math.max(secondsBySource.get(s)||0,duration(c)):s.seconds);
    const revisions=new Map(),reserved=new Set();
    for(const [s,seconds] of secondsBySource){
      const next=await motionRevision(s,indices,settings,seconds,reserved);
      revisions.set(s,next);reserved.add(next.key);
    }
    const rows=clips.slice();
    for(const {i,c,s,left,right} of intervals.slice().reverse()){
      const pieces=[],size=duration(c);
      if(left>TIME_EPS)pieces.push(sliceClip(c,0,left));
      const middle=sliceClip(c,left,right);
      middle.key=revisions.get(s).key;
      if(s.still){middle.hold=0;middle.start=left;middle.end=right;}
      pieces.push(middle);
      if(size-right>TIME_EPS)pieces.push(sliceClip(c,right,size));
      rows.splice(i,1,...pieces);
    }
    const active=intervals.find(hit=>position>=hit.at+hit.left && position<hit.at+hit.right)||intervals[0];
    const landing=position>=active.at+active.left && position<active.at+active.right?position:active.at+active.left;
    remember();
    for(const s of revisions.values())sources.set(s.key,s);
    clips=rows;pinnedSource=revisions.get(active.s);
    await seek(landing);resetProjectName();
    listMotionGroups(sources.get(clips[selected].key),group,index);
    if(settings.effect!=='wave'){$('svgEffect').value=settings.effect;showEffectSettings();}
    say(indices.map(i=>source.parts[i].label).join('・')+' に '+preciseTime(range.start)+' ～ '+preciseTime(range.end)+' の動きを適用しました');
  }catch(error){say(error.message);}
  finally{busy=false;refresh();}
}
