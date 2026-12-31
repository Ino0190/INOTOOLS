'use strict';

const motions=['still','turn','pulse','slide'];
const corners=['center','tl','tr','bl','br'];
let logoImage=null;
let logoMode='overlay';

function logoPhase(logo,local){
  const cycles=(logo.offset+local)/logo.period;
  return cycles-Math.floor(cycles);
}
function validLogo(logo){
  return logo && typeof logo.key==='string' && typeof logo.only==='boolean' &&
    motions.includes(logo.motion) && corners.includes(logo.corner) && Number.isFinite(logo.offset) &&
    Number.isFinite(logo.period) && logo.period>=.5 && logo.period<=12 &&
    Number.isFinite(logo.size) && logo.size>=.1 && logo.size<=.8;
}
function sourceKeys(rows){
  const keys=new Set();
  for(const c of rows){keys.add(c.key);if(c.logo)keys.add(c.logo.key);}
  return keys;
}
function shiftLogo(c,seconds){
  if(c.logo)c.logo={...c.logo,offset:c.logo.offset+seconds};
  return c;
}
async function prepareLogo(c,local,id){
  if(!c.logo){logoImage=null;return id===token;}
  const s=sources.get(c.logo.key);
  const image=await s.frame(logoPhase(c.logo,local)*s.seconds);
  if(id!==token)return false;
  logoImage=image;return true;
}
function drawLogo(g,image,width,height,logo,local,alone=false){
  const phase=logoPhase(logo,local),angle=phase*2*Math.PI;
  const side=Math.min(width,height)*(alone || logo.only ? .78 : logo.size);
  const fit=logo.motion==='turn'?side/Math.hypot(mediaWidth(image),mediaHeight(image)):
    side/Math.max(mediaWidth(image),mediaHeight(image));
  const w=mediaWidth(image)*fit,h=mediaHeight(image)*fit;
  const corner=alone?'center':logo.corner,margin=Math.min(width,height)*.035;
  let x=width/2,y=height/2;
  if(corner!=='center'){
    x=corner.endsWith('l')?side/2+margin:width-side/2-margin;
    y=corner.startsWith('t')?side/2+margin:height-side/2-margin;
  }
  if(logo.motion==='slide')y+=Math.sin(angle)*side*.08;
  g.save();g.translate(x,y);
  if(logo.motion==='turn')g.rotate(angle);
  if(logo.motion==='pulse'){const k=.9+.1*Math.cos(angle);g.scale(k,k);}
  g.drawImage(image,-w/2,-h/2,w,h);g.restore();
}
function logoPanel(c,locked){
  const logo=c?.logo;
  $('logoOver').disabled=locked||!c;$('logoNew').disabled=locked;
  $('logoSettings').hidden=!logo;
  for(const id of ['logoMotion','logoCorner','logoSize','logoPeriod','logoGif','logoRemove'])$(id).disabled=locked||!logo;
  if(logo){
    $('logoName').textContent=sources.get(logo.key).name;
    $('logoMotion').value=logo.motion;$('logoCorner').value=logo.corner;
    $('logoSize').value=Math.round(logo.size*100);$('logoSize').disabled=locked||logo.only;
    $('logoPeriod').value=logo.period;
  }
}
async function attachLogo(file){
  if(!file||busy||exporting||playing)return;
  busy=true;stop();refresh();
  try{
    if(!/\.(svg|png|glb)$/i.test(file.name))throw Error('SVG、PNG、GLBを選んでください');
    const key=sourceKey(file);
    if(!sources.has(key))sources.set(key,await inspectInput(file));
    const s=sources.get(key),only=logoMode==='solo'||!clips.length;
    const period=s.still?2:clamp(s.seconds,.5,12);
    const logo={key,only,period,offset:0,motion:s.still?'turn':'still',size:.25,corner:only?'center':'br'};
    if(only){
      const replace=pristine;remember(true);
      const c=newClip(key,0,0);c.hold=period;c.logo=logo;
      if(replace)clips=[];
      const at=length();clips.push(c);await seek(at,clips.length-1);resetProjectName();
    }else{
      remember();clips[selected].logo=logo;await seek(position,selected);
    }
    say(only?'ロゴのクリップを作りました':'選択中のクリップにロゴを重ねました');
  }catch(error){say(error.message);}
  finally{busy=false;refresh();}
}
function bindLogo(){
  for(const [id,mode] of [['logoNew','solo'],['logoOver','overlay']]){
    $(id).onclick=()=>{logoMode=mode;$('logoFile').click();};
  }
  $('logoFile').onchange=e=>{const f=e.target.files[0];e.target.value='';attachLogo(f);};
  for(const [id,prop] of [['logoMotion','motion'],['logoCorner','corner'],['logoSize','size'],['logoPeriod','period']]){
    $(id).onchange=()=>{
      const c=clips[selected],logo=c.logo;
      const value=prop==='period'?$(id).valueAsNumber:prop==='size'?Number($(id).value)/100:$(id).value;
      const next={...logo,[prop]:value};
      if(!validLogo(next)){panel();say('ロゴの周期は0.5〜12秒で指定してください');return;}
      const resize=prop==='period'&&logo.only&&Math.abs(c.hold-logo.period)<.000001;
      remember(resize);c.logo=next;
      if(resize)c.hold=value;
      seek(clamp(position,offset(selected),offset(selected)+duration(c)),selected);
    };
  }
  $('logoRemove').onclick=()=>{remember();delete clips[selected].logo;seek(position,selected);};
  $('logoGif').onclick=exportLogo;
}
async function exportLogo(){
  const logo=clips[selected]?.logo;
  if(!logo||busy||playing||exporting)return;
  const source=sources.get(logo.key),previous=position;
  stop();const id=token;exporting=true;refresh();interruptExport=stop;
  const c=document.createElement('canvas');c.width=c.height=512;
  const g=c.getContext('2d',{willReadFrequently:true});
  $('progressTitle').textContent='透過ロゴGIFを書き出し中';
  $('bar').value=0;$('percent').value='0%';$('progress').showModal();
  try{
    // Sample the artwork across its cycle so a frame animation can change brand colors.
    const swatch=document.createElement('canvas');swatch.width=96;swatch.height=96;
    const sample=swatch.getContext('2d',{willReadFrequently:true});
    const count=source.still?1:8,rgba=new Uint8ClampedArray(96*96*4*count);
    for(let i=0;i<count;i++){
      const img=await source.frame(i/count*source.seconds);
      sample.clearRect(0,0,96,96);sample.drawImage(img,0,0,96,96);
      rgba.set(sample.getImageData(0,0,96,96).data,i*96*96*4);
    }
    const palette=bk28Palette(rgba,255,true);
    const encoder=gifWriter(512,512,palette);
    const ticks=Math.round(logo.period*100);
    for(let t=0;t<ticks&&id===token;t+=5){
      const img=await source.frame(logoPhase(logo,t/100)*source.seconds);
      g.clearRect(0,0,512,512);drawLogo(g,img,512,512,logo,t/100,true);
      encoder.add(g.getImageData(0,0,512,512).data,Math.min(5,ticks-t));
      const ratio=Math.min(1,(t+5)/ticks);$('bar').value=ratio;$('percent').value=Math.floor(ratio*100)+'%';
      await new Promise(resolve=>setTimeout(resolve,0));
    }
    if(token===id){download(encoder.finish(),source.name.replace(/\.[^.]+$/,'')+'-ロゴ.gif');say('背景が透明なループGIFを書き出しました');}
    else say('書き出しをキャンセルしました');
  }catch(error){say('ロゴを書き出せませんでした。'+error.message);}
  finally{interruptExport=null;exporting=false;$('progress').close();await seek(previous);}
}
