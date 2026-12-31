'use strict';

const $ = id => document.getElementById(id);
const canvas = $('screen');
const ctx = canvas.getContext('2d', {alpha:false});
const movie = $('video');
const W = canvas.width, H = canvas.height;
const sources = new Map();
let clips = [], selected = 0, position = 0, history = [];
let token = 0, playing = false, busy = false, exporting = false, place = '';
let visual = movie;
let looping = false;
let pristine = true, audioContext, audioSource;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const round = v => Math.round(v * 100) / 100;
const duration = c => c.hold || c.end - c.start;
const length = () => clips.reduce((v, c) => v + duration(c), 0);
const offset = index => clips.slice(0, index).reduce((v, c) => v + duration(c), 0);
function stamp(v) {
  const tenths = Math.floor(Math.max(0, v) * 10 + 0.001);
  return String(Math.floor(tenths / 600)).padStart(2, '0') + ':' +
    String(Math.floor(tenths / 10) % 60).padStart(2, '0') + '.' + tenths % 10;
}
function clipAt(t) {
  let begin = 0;
  for (let i = 0; i < clips.length; i++) {
    if (t < begin + duration(clips[i]) - TIME_EPS) return i;
    begin += duration(clips[i]);
  }
  return Math.max(0, clips.length - 1);
}
function newClip(key, start, end) {
  return {key,start,end,hold:0,zoom:1,fx:0.5,fy:0.5,arrow:null,caption:''};
}
function say(message) { $('status').textContent = message; }
function remember(clearRange=false) {
  history.push({clips:structuredClone(clips), selected, position, marks:{...marks}});
  if(clearRange)marks={start:null,end:null};
  if (history.length > 80) history.shift();
  pristine = false;
}
function sourceKey(file) { return 'file/' + file.size + '/' + file.name; }
function onceMedia(media, event, timeout=12000) {
  return new Promise((resolve,reject) => {
    const timer = setTimeout(() => done(new Error('映像の読み込みがタイムアウトしました')), timeout);
    function done(error) {
      clearTimeout(timer);
      media.removeEventListener(event, ok);
      media.removeEventListener('error', fail);
      error ? reject(error) : resolve();
    }
    const ok = () => done();
    const fail = () => done(new Error('このブラウザで読み込めない動画形式です'));
    media.addEventListener(event, ok);
    media.addEventListener('error', fail);
  });
}
async function inspect(blob, key, name) {
  const url = URL.createObjectURL(blob);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  try {
    const loaded = onceMedia(v,'loadeddata');
    v.src = url;
    await loaded;
    if (!Number.isFinite(v.duration) || v.duration < .05 || !v.videoWidth) {
      throw new Error('長さを取得できる動画を選んでください');
    }
    const thumb = document.createElement('canvas');
    thumb.width = 144; thumb.height = Math.max(18, Math.min(160, Math.round(144*v.videoHeight/v.videoWidth)));
    thumb.getContext('2d').drawImage(v,0,0,thumb.width,thumb.height);
    return {key,name,url,originals:key==='demo'?[]:[blob],seconds:v.duration,thumb:thumb.toDataURL('image/jpeg',.72)};
  } catch(error) {
    URL.revokeObjectURL(url);
    throw error;
  } finally {
    v.removeAttribute('src'); v.load();
  }
}
async function prepare(c, local, id) {
  const s = sources.get(c.key);
  if(s.frame){
    movie.pause();
    const image=await s.frame(c.start+(c.hold?0:local),c.view3d,c.waterFill);
    if(id!==token)return false;
    visual=image;return prepareLogo(c,local,id);
  }
  if (movie.getAttribute('src') !== s.url) { movie.src = s.url; movie.load(); }
  if (movie.readyState < 1) await onceMedia(movie,'loadedmetadata');
  if (id !== token) return false;
  const time = clamp(c.start + (c.hold ? 0 : local), 0, Math.max(0,s.seconds-.001));
  if (Math.abs(movie.currentTime - time) > .002 || movie.seeking) {
    const done = onceMedia(movie,'seeked'); movie.currentTime = time; await done;
  }
  if (id !== token) return false;
  if (movie.readyState < 2) await onceMedia(movie,'loadeddata');
  if(id!==token)return false;
  visual=movie;return prepareLogo(c,local,id);
}
function frameBox(c) {
  const sourceW=mediaWidth(visual),sourceH=mediaHeight(visual);
  const crop=c.crop||{x:0,y:0,w:1,h:1};
  const width=sourceW*crop.w,height=sourceH*crop.h;
  const base=Math.min(W/width,H/height);
  const w=width*base*c.zoom,h=height*base*c.zoom;
  return {w,h,sx:sourceW*crop.x,sy:sourceH*crop.y,sw:width,sh:height,x:w>W?clamp(W/2-c.fx*w,W-w,0):(W-w)/2,
    y:h>H?clamp(H/2-c.fy*h,H-h,0):(H-h)/2};
}
function draw(c,local=position-offset(selected)) {
  ctx.fillStyle='#101313'; ctx.fillRect(0,0,W,H);
  if (!c || (visual===movie && movie.readyState<2)) return;
  const box=frameBox(c);
  if(!c.logo?.only)ctx.drawImage(visual,box.sx,box.sy,box.sw,box.sh,box.x,box.y,box.w,box.h);
  if(c.logo && logoImage)drawLogo(ctx,logoImage,W,H,c.logo,local);
  if (c.arrow) {
    const x=c.arrow.x*W, y=c.arrow.y*H;
    ctx.save();ctx.translate(x,y);
    ctx.beginPath();ctx.moveTo(0,0);ctx.lineTo(-14,46);ctx.lineTo(-22,31);
    ctx.lineTo(-69,66);ctx.lineTo(-78,54);ctx.lineTo(-30,20);ctx.lineTo(-45,13);ctx.closePath();
    ctx.strokeStyle='#172426';ctx.lineWidth=5;ctx.lineJoin='round';ctx.stroke();
    ctx.fillStyle='#ffcc6c';ctx.fill();ctx.restore();
  }
  if (c.caption) {
    ctx.font='600 38px "Hiragino Sans",sans-serif';
    const lines=[];
    for (const paragraph of c.caption.split('\n')) {
      let line='';
      for (const ch of paragraph) {
        if (line && ctx.measureText(line+ch).width > W*.85) { lines.push(line);line=''; }
        line+=ch;
      }
      lines.push(line);
    }
    // Fit long captions inside the safe area of the video.
    const scale = Math.min(1,(H*.65)/(lines.length*49));
    ctx.save();ctx.translate(W/2,H-38);ctx.scale(scale,scale);
    ctx.textAlign='center';ctx.textBaseline='middle';
    const width=Math.max(...lines.map(line=>ctx.measureText(line).width));
    ctx.fillStyle='rgba(11,19,21,.84)';ctx.fillRect(-width/2-19,-lines.length*49-5,width+38,lines.length*49+10);
    ctx.fillStyle='white';lines.forEach((line,i)=>ctx.fillText(line,0,(i-lines.length+.5)*49));ctx.restore();
  }
}
function transport() {
  $('seek').max=length();
  $('seek').value=position;
  $('clock').value=preciseTime(position);$('length').textContent=stamp(length());
  $('playline').style.left=(length()?100*position/length():0)+'%';
  $('play').textContent=playing?'Ⅱ':'▶';$('play').setAttribute('aria-label',playing?'一時停止':'再生');
}
function setPlace(mode) {
  place=mode;canvas.classList.toggle('aim',!!mode);
  for (const id of ['focus','arrow']) $(id).setAttribute('aria-pressed',String(mode===id));
}
function panel() {
  const c=clips[selected],locked=busy||exporting||playing;
  $('number').textContent=c?String(selected+1).padStart(2,'0'):'';
  $('sourceName').textContent=c?sources.get(c.key).name:'素材を追加してください';
  $('endLabel').firstChild.textContent=c?.hold?'静止の長さ（秒）':'終了（秒）';
  $('start').value=c?round(c.start):'';$('end').value=c?round(c.hold||c.end):'';
  $('zoom').value=c?.zoom||1;$('zoomValue').value=Math.round(100*(c?.zoom||1))+'%';
  $('caption').value=c?.caption||'';$('clearArrow').hidden=!c?.arrow;
  for (const id of ['start','end','zoom','focus','arrow','caption','clearArrow','remove','freeze','split']) $(id).disabled=!c||locked;
  $('split').disabled ||= !!c?.hold;
  $('freeze').disabled ||= !!c?.hold;
  $('left').disabled=locked||selected<=0;$('right').disabled=locked||selected>=clips.length-1;
  $('undo').disabled=locked||!history.length;
  for(const id of ['add','open']) $(id).disabled=locked;
  for(const id of ['export','format','save','archive']) $(id).disabled=locked||!c;
  editPanel(locked);logoPanel(c,locked);materialPanel(c,locked);motionPanel(c,locked);waterPanel(c,locked);
  if(c?.logo?.only){for(const id of ['crop','focus','zoom'])$(id).disabled=true;}
  $('seek').disabled=busy||exporting||!c;$('play').disabled=busy||exporting||!c;
}
function timeline() {
  $('count').textContent=clips.length+' クリップ';
  const nodes=clips.map((c,i)=>{
    const btn=document.createElement('button');btn.className='clip';btn.type='button';
    if(i===selected && !busy && !exporting && !playing)addTrimHandles(btn,i);
    const s=sources.get(c.key);
    btn.style.backgroundImage='url("'+s.thumb+'")';
    showWaterThumbnail(btn,s,c.waterFill);
    btn.setAttribute('aria-current',String(i===selected));
    btn.setAttribute('aria-label',(i+1)+'番 '+s.name+' '+stamp(duration(c)));
    const label=document.createElement('span');label.textContent=(c.hold?'Ⅱ ':'')+(c.caption||s.name);
    btn.append(label);
    btn.onclick=e=>{
      if (exporting||busy) return;
      const rect=btn.getBoundingClientRect();
      const fraction=e.detail?clamp((e.clientX-rect.left)/rect.width,0,.999):0;
      seek(offset(i)+duration(c)*fraction,i);
    };
    return btn;
  });
  $('track').style.gridTemplateColumns=clips.map(c=>'minmax(0,'+duration(c)+'fr)').join(' ');
  $('track').replaceChildren(...nodes);
  $('ruler').replaceChildren(...Array.from({length:6},(_,i)=>{
    const t=document.createElement('span');t.textContent=stamp(length()*i/5);return t;
  }));
}
function refresh() { panel();timeline();transport();renderMotionSchedule(); }
function stop() { token++;playing=false;looping=false;movie.pause(); }
async function seek(t,which=null) {
  stop();setPlace('');position=clamp(t,0,length());
  selected=which===null?clipAt(position):which;
  refresh();const c=clips[selected],id=token;
  if (!c) {draw(null);return;}
  try {if(await prepare(c,position-offset(selected),id)) draw(c);}
  catch(error){if(id===token)say(error.message);}
}
function atCut() {
  const c=clips[selected];
  return clamp(c.start+position-offset(selected),c.start,c.end);
}
function addStill() {
  const c=clips[selected],pieces=[];
  let time=atCut();
  if(time-c.start<=TIME_EPS)time=c.start;
  else if(c.end-time<=TIME_EPS)time=c.end;
  const frameTime=Math.min(time,sources.get(c.key).seconds-.001);
  if(time-c.start>TIME_EPS)pieces.push({...c,end:time});
  const i=selected+pieces.length;
  pieces.push(shiftLogo({...c,start:frameTime,end:frameTime,hold:2},time-c.start));
  if(c.end-time>TIME_EPS)pieces.push(shiftLogo({...c,start:time},time-c.start));
  remember(true);clips.splice(selected,1,...pieces);seek(offset(i),i);say('2秒の静止を挿入しました');
}
$('split').onclick=()=>{
  const c=clips[selected],t=atCut();
  if (t-c.start<=TIME_EPS || c.end-t<=TIME_EPS){say('分割する位置まで再生ヘッドを動かしてください');return;}
  remember(true);clips.splice(selected,1,{...c,end:t},shiftLogo({...c,start:t},t-c.start));
  const i=selected+1;seek(offset(i),i);say('再生位置で分割しました');
};
$('freeze').onclick=addStill;
for(const [id,step] of [['left',-1],['right',1]]) $(id).onclick=()=>{
  const i=selected+step;remember(true);const c=clips.splice(selected,1)[0];clips.splice(i,0,c);seek(offset(i),i);
};
$('undo').onclick=()=>{const h=history.pop();if(h){pinnedSource=null;clips=h.clips;marks=h.marks;seek(h.position,h.selected);resetProjectName();say('直前の編集を取り消しました');}};
function trim() {
  const c=clips[selected],s=sources.get(c.key);
  const start=$('start').valueAsNumber,end=$('end').valueAsNumber;
  if (!Number.isFinite(start)||!Number.isFinite(end)||start<0||start>=s.seconds ||
      (c.hold?end<.04||end>3600:end-start<.04||end>s.seconds+.006)){
    panel();say('開始・終了または静止時間を確認してください');return;
  }
  remember(true);if(!c.hold)shiftLogo(c,start-c.start);c.start=start;if(c.hold){c.hold=end;c.end=start;}else c.end=Math.min(end,s.seconds);
  seek(offset(selected),selected);say('クリップの範囲を更新しました');
}
$('start').onchange=trim;$('end').onchange=trim;
for(const [id,prop] of [['zoom','zoom'],['caption','caption']]) {
  let editing=false;
  $(id).oninput=()=>{if(!editing){remember();editing=true;}
    const c=clips[selected];c[prop]=id==='zoom'?Number($(id).value):$(id).value;
    $('zoomValue').value=Math.round(c.zoom*100)+'%';draw(c);$('undo').disabled=false;};
  $(id).onchange=()=>{editing=false;timeline();};
  $(id).onblur=()=>{editing=false;};
}
for(const id of ['focus','arrow']) $(id).onclick=()=>{
  setPlace(place===id?'':id);say(place?'プレビューで位置をクリックしてください':'');
};
canvas.onclick=e=>{
  if(playing||busy||exporting||!clips[selected])return;
  const rect=canvas.getBoundingClientRect(),x=clamp((e.clientX-rect.left)/rect.width,0,1),y=clamp((e.clientY-rect.top)/rect.height,0,1);
  const c=clips[selected];
  if(!place){selectGroupAt(c,x,y,e.shiftKey);return;}
  remember();
  if(place==='arrow')c.arrow={x,y};
  else{const b=frameBox(c);c.fx=clamp((x*W-b.x)/b.w,0,1);c.fy=clamp((y*H-b.y)/b.h,0,1);if(c.zoom===1)c.zoom=1.5;}
  setPlace('');panel();draw(c);say('');
};
$('clearArrow').onclick=()=>{remember();clips[selected].arrow=null;panel();draw(clips[selected]);};
$('seek').oninput=()=>seek(Number($('seek').value));

function frameLoop(check) {
  return new Promise((resolve,reject)=>{
    async function frame(){
      try{if(await check()){resolve();return;}}catch(error){reject(error);return;}
      requestAnimationFrame(frame);
    }
    frame();
  });
}
async function run(from,recorder=null,until=length(),repeat=false) {
  stop();const id=token;playing=true;looping=repeat;setPlace('');
  try {
    do {
      for(let i=clipAt(from);i<clips.length && id===token;i++) {
        const c=clips[i],begin=offset(i),local=clamp(from-begin,0,duration(c));
        const limit=Math.min(duration(c),until-begin);
        if(limit<=local+TIME_EPS)break;
        selected=i;position=begin+local;refresh();
        if(!await prepare(c,local,id))return false;
        draw(c);
        const artwork=sources.get(c.key).frame;
        const clockDriven=!!c.hold||!!artwork;
        if(!clockDriven)await movie.play();
        if(id!==token)return false;
        if(recorder?.state==='inactive')recorder.start(250);
        else if(recorder?.state==='paused')recorder.resume();
        const start=performance.now();let last=local,lastMove=start;
        await frameLoop(async()=>{
          if(id!==token)return true;
          if(!clockDriven&&movie.error)throw new Error('動画を再生できませんでした');
          const now=performance.now();
          const elapsed=clockDriven?local+(now-start)/1000:Math.max(0,movie.currentTime-c.start);
          if(!clockDriven&&elapsed===last&&!movie.ended&&now-lastMove>10000)throw new Error('動画の再生が停止しました');
          if(elapsed!==last){last=elapsed;lastMove=now;}
          if(artwork&&!c.hold && !await prepare(c,Math.min(elapsed,Math.max(0,limit-.0001)),id))return true;
          if(c.logo && (!artwork||c.hold) && !await prepareLogo(c,Math.min(elapsed,limit),id))return true;
          position=begin+Math.min(elapsed,limit);draw(c);transport();
          if(recorder){
            const ratio=(position-from)/(until-from);$('bar').value=ratio;$('percent').value=Math.floor(ratio*100)+'%';
          }
          return elapsed>=limit||(!clockDriven&&movie.ended);
        });
        if(id!==token)return false;
        if(recorder?.state==='recording')recorder.pause();
        movie.pause();
      }
    }while(repeat && id===token);
    return id===token;
  } finally {
    if(id===token){movie.pause();playing=false;looping=false;refresh();}
  }
}
$('play').onclick=async()=>{
  if(playing){stop();refresh();return;}
  try{if(audioContext)await audioContext.resume();await run(position>=length()-.04?0:position);}
  catch(error){say(error.message);}
};
function download(blob,filename) {
  const a=document.createElement('a'),url=URL.createObjectURL(blob);
  a.href=url;a.download=filename;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
}
function title() {return sources.get(clips[0]?.key)?.name.replace(/\.[a-z0-9]+$/i,'')||'MovieKit';}
function mp4Type() {
  if(!window.MediaRecorder||!canvas.captureStream)return '';
  return ['video/mp4;codecs=avc1.42001E,mp4a.40.2','video/mp4;codecs=avc1,opus','video/mp4'].find(type=>MediaRecorder.isTypeSupported(type))||'';
}
let interruptExport=null;
$('export').onclick=()=>exportMovie(0,length(),false);
async function exportMovie(start,end,rangeOnly){
  if(busy||exporting||playing||end-start<=TIME_EPS)return;
  const suffix=rangeOnly?'-区間':'-編集';
  if($('format').value==='gif')return exportGif(start,end,suffix);
  $('progressTitle').textContent='MP4を書き出し中';
  const type=mp4Type();
  if(!type){say('このブラウザはMP4記録に対応していません。最新版のChromeまたはSafariで開いてください');return;}
  const previous=position;
  exporting=true;setPlace('');refresh();
  let mix,stream,recorder,complete=false,failed=null,cancelled=false;
  interruptExport=()=>{cancelled=true;stop();};
  $('bar').value=0;$('percent').value='0%';$('progress').showModal();
  try{
    if(!audioContext){
      audioContext=new AudioContext();
      audioSource=audioContext.createMediaElementSource(movie);
      audioSource.connect(audioContext.destination);
    }
    await audioContext.resume();
    if(cancelled){say('書き出しをキャンセルしました');return;}
    mix=audioContext.createMediaStreamDestination();audioSource.connect(mix);
    stream=canvas.captureStream(30);
    for(const t of mix.stream.getAudioTracks())stream.addTrack(t);
    recorder=new MediaRecorder(stream,{mimeType:type,videoBitsPerSecond:5500000});
    const chunks=[];
    const stopped=new Promise(resolve=>{
      recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
      recorder.onstop=resolve;
      recorder.onerror=e=>{failed=e.error||new Error('MP4の記録に失敗しました');stop();};
    });
    complete=await run(start,recorder,end);
    if(recorder.state!=='inactive'){recorder.stop();await stopped;}
    if(failed)throw failed;
    if(complete){
      const blob=new Blob(chunks,{type:'video/mp4'});
      if(!blob.size)throw new Error('映像データを記録できませんでした');
      download(blob,title()+suffix+'.mp4');say('MP4を書き出しました');
    }else say('書き出しをキャンセルしました');
  }catch(error){say('書き出しを完了できませんでした。'+error.message);}
  finally{
    if(recorder&&recorder.state!=='inactive')recorder.stop();
    if(mix)audioSource.disconnect(mix);
    stream?.getTracks().forEach(t=>t.stop());interruptExport=null;
    exporting=false;$('progress').close();await seek(previous);
  }
}
$('cancel').onclick=()=>interruptExport?.();
$('progress').oncancel=e=>{e.preventDefault();interruptExport?.();};
document.addEventListener('visibilitychange',()=>{
  if(document.hidden && playing){if(exporting)interruptExport?.();else{stop();refresh();}}
});
function resetProjectName() {$('projectName').textContent=title();}
async function inspectInput(file){
  if(/\.glb$/i.test(file.name))return inspectModel(file,sourceKey(file));
  return artType(file)?inspectArt(file,sourceKey(file)):inspect(file,sourceKey(file),file.name);
}
async function importFiles(list,atPlayhead=false) {
  if (!list.length||busy||exporting)return;
  stop();busy=true;refresh();
  const added=[];const errors=[];
  try {
    for(const item of groupInputs(list)){
      const sequence=Array.isArray(item);
      const key=sequence?sequenceKey(item):sourceKey(item);
      try{
        if(!sources.has(key))sources.set(key,sequence?await inspectSequence(item):await inspectInput(item));
        const source=sources.get(key),clip=newClip(key,0,source.still?0:source.seconds);
        if(source.still)clip.hold=3;
        added.push(clip);
      }catch(error){errors.push((sequence?item[0]:item).name+'（'+error.message+'）');}
    }
    if(added.length) {
      if(atPlayhead&&!pristine)await insertAtPlayhead(added);
      else{
        const replace=pristine;remember(true);
        if(replace)clips=[];
        const i=clips.length;clips.push(...added);await seek(offset(i),i);resetProjectName();
      }
    }
    say(errors.length?'読み込み失敗 '+errors.join('、'):added.length+'件の素材を追加しました');
  }finally{busy=false;refresh();}
}
$('add').onclick=()=>$('files').click();
$('files').onchange=async e=>{const list=Array.from(e.target.files);e.target.value='';await importFiles(list);};
document.addEventListener('dragover',e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();});
document.addEventListener('drop',e=>{
  if(!e.dataTransfer.types.includes('Files'))return;
  e.preventDefault();if(!busy&&!exporting)importFiles(Array.from(e.dataTransfer.files));
});
function recipe() {
  const sequences={};
  for(const key of sourceKeys(clips)){
    const s=sources.get(key);
    if(s.sequence)sequences[key]=s.originals.map(sourceKey);
  }
  return {format:'MovieKit',version:2,clips,sequences,motionSelection:savedMotionSelection()};
}
$('save').onclick=()=>{
  download(new Blob([JSON.stringify(recipe(),null,2)],{type:'application/json'}),title()+'.moviekit.json');
  say('編集JSONを保存しました。再開時には使った元素材も選んでください');
};
$('archive').onclick=async()=>{
  busy=true;stop();refresh();
  try{
    const data=recipe(),files=Object.create(null),seen=new Set();
    data.assets=[];
    for(const key of sourceKeys(clips)){
      for(const file of sources.get(key).originals){
        const id=sourceKey(file);if(seen.has(id))continue;
        seen.add(id);
        const ext=(file.name.match(/\.[a-z0-9]{1,10}$/i)||[''])[0];
        const path='assets/'+String(data.assets.length+1).padStart(4,'0')+ext;
        files[path]=new Uint8Array(await file.arrayBuffer());
        data.assets.push({key:id,path,name:file.name,type:file.type});
      }
    }
    files['project.json']=fflate.strToU8(JSON.stringify(data,null,2));
    download(new Blob([fflate.zipSync(files,{level:0})],{type:'application/zip'}),title()+'.moviekit.zip');
    say('編集データと使用素材をZIPに保存しました');
  }catch(error){say('ZIPを保存できませんでした。'+error.message);}
  finally{busy=false;refresh();}
};
$('open').onclick=()=>{say('編集用ZIP、または編集JSONと元素材を選んでください');$('projectFiles').click();};
async function readProject(files){
  const archive=files.find(f=>/\.zip$/i.test(f.name));
  if(!archive){
    const json=files.find(f=>/\.json$/i.test(f.name));
    if(!json)throw Error('編集用ZIPまたはJSONを選んでください');
    return {data:JSON.parse(await json.text()),files};
  }
  const zip=fflate.unzipSync(new Uint8Array(await archive.arrayBuffer()));
  if(!zip['project.json'])throw Error('MovieKitの編集用ZIPを選んでください');
  const data=JSON.parse(fflate.strFromU8(zip['project.json']));
  if(!Array.isArray(data.assets))throw Error('ZIPの素材一覧を読み込めません');
  const originals=data.assets.map(a=>{
    if(!Object.hasOwn(zip,a.path)||typeof a.name!=='string')throw Error('ZIPに必要な素材がありません');
    const file=new File([zip[a.path]],a.name,{type:a.type});
    if(sourceKey(file)!==a.key)throw Error('ZIPの素材と編集データが一致しません');
    return file;
  });
  return {data,files:originals,archived:true};
}
function validClip(c,seconds) {
  const unit=n=>Number.isFinite(n)&&n>=0&&n<=1;
  return c && Number.isFinite(c.start)&&c.start>=0&&c.start<seconds &&
    Number.isFinite(c.end)&&c.end<=seconds+.005 && Number.isFinite(c.hold) &&
    (c.hold===0?c.end-c.start>TIME_EPS:c.hold>TIME_EPS&&c.hold<=3600&&c.end===c.start) &&
    (c.waterFill==null||validWaterFill(c.waterFill))&&
    (c.view3d==null||(['auto','orbit','fixed'].includes(c.view3d.mode)&&[0,90,-90,180].includes(c.view3d.yaw)))&&(c.logo==null||validLogo(c.logo))&&(c.crop==null||validCrop(c.crop))&&Number.isFinite(c.zoom)&&c.zoom>=1&&c.zoom<=4&&unit(c.fx)&&unit(c.fy)&&
    (c.arrow===null||(unit(c.arrow?.x)&&unit(c.arrow?.y)))&&typeof c.caption==='string'&&c.caption.length<=180;
}
$('projectFiles').onchange=async e=>{
  const files=Array.from(e.target.files);e.target.value='';
  if(!files.length)return;
  busy=true;stop();refresh();const fresh=new Map();
  try{
    const {data,files:media,archived}=await readProject(files);
    if(data.format!=='MovieKit'||![1,2].includes(data.version)||!Array.isArray(data.clips)||!data.clips.length)throw Error('MovieKitの編集データを選んでください');
    const supplied=new Map(media.map(f=>[sourceKey(f),f]));
    function original(key){
      const file=supplied.get(key);
      if(!file)throw Error('必要な元素材がありません（'+key.split('/').slice(2).join('/')+'）');
      return file;
    }
    for(const key of sourceKeys(data.clips)){
      if(key==='demo'){
        if(!sources.has(key))fresh.set(key,await legacyDemo());
        continue;
      }
      if(!archived && sources.has(key))continue;
      if(key.startsWith('sequence/')){
        const keys=data.sequences?.[key];
        if(!Array.isArray(keys)||keys.length<2)throw Error('連番のコマ一覧を読み込めません');
        const frames=keys.map(original);
        if(sequenceKey(frames)!==key)throw Error('連番と編集データが一致しません');
        fresh.set(key,await inspectSequence(frames));
      }else fresh.set(key,await inspectInput(original(key)));
    }
    for(const c of data.clips){
      if(c.logo && !(fresh.get(c.logo.key)||sources.get(c.logo.key))?.frame)throw Error('ロゴの元素材がありません');
      if(!validClip(c,(fresh.get(c.key)||sources.get(c.key))?.seconds))throw new Error('クリップの値を読み取れません');
    }
    remember(true);for(const [k,v] of fresh){
      const old=sources.get(k);if(old?.url)URL.revokeObjectURL(old.url);
      sources.set(k,v);
    }
    fresh.clear();
    clipboard=[];clips=data.clips;await seek(restoreMotionSelection(data.motionSelection));resetProjectName();say('編集データを開きました');
  }catch(error){say(error.message);}
  finally{for(const s of fresh.values())if(s.url)URL.revokeObjectURL(s.url);busy=false;refresh();}
};
function editingText(target){
  return target.isContentEditable||!!target.closest('textarea,input:not([type="range"]),select,dialog');
}
document.addEventListener('paste',e=>{
  if(busy||exporting||playing||editingText(e.target))return;
  const files=Array.from(e.clipboardData?.files||[]);
  if(files.length){e.preventDefault();importFiles(files.map(uniqueMaterial),true);}
  else if(clipboard.length){e.preventDefault();editSelection('paste');}
});
document.addEventListener('keydown',e=>{
  if(busy||exporting||editingText(e.target)||e.isComposing||e.altKey)return;
  const mod=e.metaKey||e.ctrlKey,key=e.key.toLowerCase();
  if(mod && !e.shiftKey && ['z','x','c'].includes(key)){
    if(playing || (key!=='z' && !window.getSelection().isCollapsed))return;
    const id={z:'undo',x:'cut',c:'copy'}[key];
    if(!$(id).disabled){e.preventDefault();$(id).click();}
    return;
  }
  if(mod||e.shiftKey)return;
  if(e.code==='Space'){
    if(!e.target.closest('button')){e.preventDefault();$('play').click();}
    return;
  }
  if(playing)return;
  const id={s:'split',i:'markIn',o:'markOut',arrowleft:'prevFrame',arrowright:'nextFrame',delete:'remove',backspace:'remove'}[key];
  if(id && !$(id).disabled){e.preventDefault();$(id).click();}
});
async function legacyDemo() {
  if(typeof sampleVideoBase64==='undefined'){
    await new Promise((resolve,reject)=>{
      const script=document.createElement('script');script.src='sample.js';
      script.onload=resolve;script.onerror=()=>reject(Error('旧サンプルの動画を読み込めません'));document.head.append(script);
    });
  }
  const bytes=Uint8Array.from(atob(sampleVideoBase64),ch=>ch.charCodeAt(0));
  return inspect(new Blob([bytes],{type:'video/mp4'}),'demo','SHONAN JAZZ');
}
async function init() {
  busy=true;refresh();
  try{
    const poster=jazzPoster();
    const original=await inspectInput(poster);sources.set(original.key,original);
    const single=await inspectInput(await crossingPoster(poster));sources.set(single.key,single);
    const three=await inspectInput(await crossingPoster(poster,'three'));sources.set(three.key,three);
    const s=await inspectInput(await crossingPoster(jazzPoster(true),'sea'));
    sources.set(s.key,s);
    clips=[newClip(s.key,0,5),newClip(s.key,5,10),newClip(s.key,10,15)];
    clips[0].waterFill=waterPreset('sea');clips[1].waterFill=waterPreset('rgb');
    await seek(0);resetProjectName();say('5秒ごとに、海の濃淡・光の三原色・線のみを見比べられます');
  }catch(error){say(error.message);}
  finally{busy=false;refresh();}
}
bindEditing();bindLogo();bindMotionSelection();bindWaterFill();$('partApply').onclick=applyPartMotion;
$('waveStrength').oninput=()=>{$('waveAmount').value=$('waveStrength').value+'%';};
init().then(initMaterial);
