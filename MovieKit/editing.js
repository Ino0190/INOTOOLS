'use strict';

const TIME_EPS = .000001;
const EDIT_FPS = 30;
let marks = {start:null, end:null};
let clipboard = [];
let trimDrag = null;
let rangeDrag = null;
let cropDraft = null;
let cropStart = null;

function markedRange(){
  return marks.start!==null && marks.end!==null && marks.end-marks.start>TIME_EPS ? marks : null;
}
function editRange(){
  if(marks.start!==null || marks.end!==null)return markedRange();
  if(!clips[selected])return null;
  const start=offset(selected);
  return {start,end:start+duration(clips[selected])};
}
function preciseTime(seconds){
  if(seconds===null)return '—';
  const ms=Math.round(seconds*1000);
  return String(Math.floor(ms/60000)).padStart(2,'0')+':'+
    String(Math.floor(ms/1000)%60).padStart(2,'0')+'.'+String(ms%1000).padStart(3,'0');
}
function markTime(which){
  marks[which]=position;
  if(marks.start!==null && marks.end!==null && marks.end<=marks.start+TIME_EPS){
    marks[which==='start'?'end':'start']=null;
  }
  panel();
}
function editPanel(locked){
  const range=markedRange(), target=editRange(), hasMarks=marks.start!==null||marks.end!==null;
  for(const id of ['markIn','markOut','prevFrame','nextFrame','crop'])$(id).disabled=locked||!clips.length;
  for(const id of ['cut','copy','remove'])$(id).disabled=locked||!target;
  $('paste').disabled=locked||!clipboard.length;
  $('keep').disabled=locked||!range;
  $('clearMarks').disabled=locked||!hasMarks;
  $('loopRange').disabled=busy||exporting||!range;
  $('loopRange').textContent=looping?'■ ループ停止':'⟳ 区間ループ';
  $('rangeExport').disabled=locked||!range;
  $('rangeExport').textContent='区間を'+$('format').value.toUpperCase()+'に書き出す';
  $('markTimes').textContent=preciseTime(marks.start)+' – '+preciseTime(marks.end);
  $('remove').textContent=hasMarks?'区間を削除':'クリップを削除';
  $('crop').textContent=clips[selected]?.crop?'画面の切り抜きを変更':'画面を切り抜く';
  const band=$('rangeBand');
  band.hidden=!range;
  if(range){
    band.style.left=100*range.start/length()+'%';
    band.style.width=100*(range.end-range.start)/length()+'%';
  }
}
function sliceClip(c,left,right){
  const part=structuredClone(c);
  if(c.hold)part.hold=right-left;
  else{
    part.start=c.start+left;
    part.end=right>=duration(c)?c.end:c.start+right;
  }
  return shiftLogo(part,left);
}
function sliceClips(start,end){
  const result=[];
  let at=0;
  for(const c of clips){
    const size=duration(c);
    const left=Math.max(0,start-at),right=Math.min(size,end-at);
    if(right-left>TIME_EPS){
      result.push(sliceClip(c,left,right));
    }
    at+=size;
    if(at>=end-TIME_EPS)break;
  }
  return result;
}
async function insertAtPlayhead(pieces){
  const at=position;
  const before=sliceClips(0,at),after=sliceClips(at,length());
  remember(true);
  clips=[...before,...structuredClone(pieces),...after];
  await seek(at,before.length);resetProjectName();
}
function editSelection(action){
  if(busy||playing||exporting)return;
  if(action==='paste'){
    if(clipboard.length){insertAtPlayhead(clipboard);say('再生位置に貼り付けました');}
    return;
  }
  const range=editRange();
  if(!range)return;
  const {start,end}=range,parts=sliceClips(start,end);
  if(action==='copy'||action==='cut')clipboard=parts;
  if(action==='copy'){panel();say('選択部分をコピーしました');return;}
  const next=action==='keep'?parts:[...sliceClips(0,start),...sliceClips(end,length())];
  remember(true);clips=next;
  seek(action==='keep'?0:Math.min(start,length()));resetProjectName();
  say({cut:'選択部分を切り取りました',remove:'選択部分を削除しました',keep:'選択区間だけを残しました'}[action]);
}
function stepFrame(direction){
  const frame=position*EDIT_FPS;
  const next=direction>0?Math.floor(frame+TIME_EPS)+1:Math.ceil(frame-TIME_EPS)-1;
  seek(clamp(next/EDIT_FPS,0,length()));
}
function laneTime(x){
  const rect=$('rangeLane').getBoundingClientRect();
  return length()*clamp((x-rect.left)/rect.width,0,1);
}
function addTrimHandles(button,i){
  for(const side of ['start','end']){
    const handle=document.createElement('span');
    handle.className='trim-handle '+side;
    handle.title=side==='start'?'先頭をドラッグしてトリミング':'末尾をドラッグしてトリミング';
    handle.setAttribute('aria-hidden','true');
    handle.onpointerdown=e=>{
      if(e.button!==0||busy||playing||exporting)return;
      e.preventDefault();e.stopPropagation();
      const rect=$('track').getBoundingClientRect();
      trimDrag={side,i,x:e.clientX,secondsPerPixel:length()/rect.width,pointer:e.pointerId};
      $('track').setPointerCapture(e.pointerId);
    };
    button.append(handle);
  }
}
function trimDelta(d,x){
  const c=clips[d.i],total=sources.get(c.key).seconds;
  const raw=Math.round((x-d.x)*d.secondsPerPixel*EDIT_FPS)/EDIT_FPS;
  const min=Math.min(1/EDIT_FPS,duration(c));
  if(c.hold)return d.side==='start'?clamp(raw,c.hold-3600,c.hold-min):clamp(raw,min-c.hold,3600-c.hold);
  return d.side==='start'?clamp(raw,-c.start,duration(c)-min):clamp(raw,min-duration(c),total-c.end);
}
function finishTrim(e,commit){
  const d=trimDrag;if(!d||d.pointer!==e.pointerId)return;
  trimDrag=null;$('trimGuide').hidden=true;
  if(!commit){say('');return;}
  const delta=trimDelta(d,e.clientX);
  if(Math.abs(delta)<TIME_EPS)return;
  const c=clips[d.i];remember(true);
  if(d.side==='start')shiftLogo(c,delta);
  if(c.hold)c.hold+=d.side==='start'?-delta:delta;
  else c[d.side]+=delta;
  const begin=offset(d.i);
  seek(d.side==='start'?begin:begin+Math.max(0,duration(c)-1/EDIT_FPS),d.i);
  say('クリップをトリミングしました');
}
function bindTrack(){
  const track=$('track'),lane=$('rangeLane');
  $('trackZoom').onchange=()=>{
    const area=$('trackContent'),scroll=$('trackScroll');
    area.style.width=100*Number($('trackZoom').value)+'%';
    scroll.scrollLeft=Math.max(0,area.clientWidth*(length()?position/length():0)-scroll.clientWidth/2);
  };
  track.onpointermove=e=>{
    const d=trimDrag;if(!d||d.pointer!==e.pointerId)return;
    const delta=trimDelta(d,e.clientX),c=clips[d.i];
    const edge=offset(d.i)+(d.side==='end'?duration(c):0)+delta;
    $('trimGuide').hidden=false;$('trimGuide').style.left=100*clamp(edge/length(),0,1)+'%';
    const size=duration(c)+(d.side==='end'?delta:-delta);
    say('トリミング後の長さ '+preciseTime(size));
  };
  track.onpointerup=e=>finishTrim(e,true);
  track.onlostpointercapture=e=>finishTrim(e,false);
  lane.onpointerdown=e=>{
    if(e.button!==0||busy||exporting||!clips.length)return;
    e.preventDefault();if(playing){stop();refresh();}
    rangeDrag={pointer:e.pointerId,x:e.clientX,time:laneTime(e.clientX),previous:{...marks},moved:false};
    lane.setPointerCapture(e.pointerId);
  };
  lane.onpointermove=e=>{
    if(!rangeDrag||rangeDrag.pointer!==e.pointerId)return;
    if(Math.abs(e.clientX-rangeDrag.x)<3&&!rangeDrag.moved)return;
    rangeDrag.moved=true;const t=laneTime(e.clientX);
    marks={start:Math.min(t,rangeDrag.time),end:Math.max(t,rangeDrag.time)};panel();
  };
  lane.onpointerup=e=>{
    if(!rangeDrag||rangeDrag.pointer!==e.pointerId)return;
    const moved=rangeDrag.moved;rangeDrag=null;
    seek(moved?marks.start:laneTime(e.clientX));
  };
  lane.onlostpointercapture=e=>{
    if(rangeDrag?.pointer===e.pointerId){marks=rangeDrag.previous;rangeDrag=null;panel();}
  };
}
function validCrop(r){
  return r && [r.x,r.y,r.w,r.h].every(Number.isFinite) && r.x>=0 && r.y>=0 &&
    r.w>0 && r.h>0 && r.x+r.w<=1+1e-9 && r.y+r.h<=1+1e-9;
}
function paintCrop(){
  const c=$('cropView'),g=c.getContext('2d');
  g.clearRect(0,0,c.width,c.height);g.drawImage(visual,0,0,c.width,c.height);
  if(!cropDraft)return;
  const x=cropDraft.x*c.width,y=cropDraft.y*c.height,w=cropDraft.w*c.width,h=cropDraft.h*c.height;
  g.fillStyle='rgba(0,0,0,.55)';g.beginPath();g.rect(0,0,c.width,c.height);g.rect(x,y,w,h);g.fill('evenodd');
  g.strokeStyle='white';g.lineWidth=2;g.strokeRect(x,y,w,h);
}
function cropPoint(e){
  const rect=$('cropView').getBoundingClientRect();
  return {x:clamp((e.clientX-rect.left)/rect.width,0,1),y:clamp((e.clientY-rect.top)/rect.height,0,1)};
}
function bindCrop(){
  const dialog=$('cropDialog'),view=$('cropView');
  $('crop').onclick=async()=>{
    const pending=seek(position,selected),id=token;
    await pending;
    if(id!==token||playing||busy||exporting||dialog.open||!clips[selected])return;
    const w=mediaWidth(visual),h=mediaHeight(visual);
    if(!w||!h)return;
    const scale=Math.min(900/w,540/h,1);
    view.width=Math.max(1,Math.round(w*scale));view.height=Math.max(1,Math.round(h*scale));
    cropDraft=clips[selected].crop||null;paintCrop();dialog.showModal();
  };
  view.onpointerdown=e=>{
    if(e.button!==0||cropStart)return;
    cropStart={...cropPoint(e),pointer:e.pointerId,old:cropDraft};view.setPointerCapture(e.pointerId);
  };
  view.onpointermove=e=>{
    if(cropStart?.pointer!==e.pointerId)return;
    const p=cropPoint(e);
    cropDraft={x:Math.min(p.x,cropStart.x),y:Math.min(p.y,cropStart.y),w:Math.abs(p.x-cropStart.x),h:Math.abs(p.y-cropStart.y)};
    paintCrop();
  };
  view.onpointerup=e=>{
    if(cropStart?.pointer!==e.pointerId)return;
    if(!cropDraft||cropDraft.w*view.width<2||cropDraft.h*view.height<2)cropDraft=cropStart.old;
    cropStart=null;paintCrop();
  };
  view.onlostpointercapture=()=>{if(cropStart){cropDraft=cropStart.old;cropStart=null;paintCrop();}};
  $('cropReset').onclick=()=>{cropDraft=null;paintCrop();};
  $('cropCancel').onclick=()=>dialog.close();
  $('cropApply').onclick=()=>{
    const c=clips[selected];remember();
    if(cropDraft)c.crop={...cropDraft};else delete c.crop;
    dialog.close();panel();draw(c);say('画面の切り抜きを更新しました');
  };
  dialog.onclose=()=>{cropStart=null;};
}
function bindEditing(){
  $('markIn').onclick=()=>markTime('start');$('markOut').onclick=()=>markTime('end');
  $('clearMarks').onclick=()=>{marks={start:null,end:null};panel();};
  $('prevFrame').onclick=()=>stepFrame(-1);$('nextFrame').onclick=()=>stepFrame(1);
  for(const id of ['cut','copy','paste','keep','remove'])$(id).onclick=()=>editSelection(id);
  $('loopRange').onclick=async()=>{
    if(looping){stop();refresh();return;}
    const range=markedRange();if(!range)return;
    try{if(audioContext)await audioContext.resume();await run(range.start,null,range.end,true);}
    catch(e){say(e.message);}
  };
  $('rangeExport').onclick=()=>{const r=markedRange();if(r)exportMovie(r.start,r.end,true);};
  $('format').onchange=panel;
  bindTrack();bindCrop();
}
