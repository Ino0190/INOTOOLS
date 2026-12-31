'use strict';

function uniqueMaterial(file,reserved){
  let candidate=file,n=1;
  while(sources.has(sourceKey(candidate))||reserved?.has(sourceKey(candidate))){
    const suffix=file.name.lastIndexOf('.');
    const name=file.name.slice(0,suffix)+' ('+(++n)+')'+file.name.slice(suffix);
    candidate=new File([file],name,{type:file.type,lastModified:file.lastModified});
  }
  return candidate;
}
function materialPanel(c,locked){
  const s=c&&sources.get(c.key),logo=c?.logo&&sources.get(c.logo.key);
  $('modelView').hidden=!s?.model;
  $('modelMode').value=c?.view3d?.mode||'auto';$('modelYaw').value=c?.view3d?.yaw||0;
  $('editMaterial').hidden=!s?.maker;
  $('editLogoMaterial').hidden=!logo?.maker||c.logo.key===c.key;
  if(s?.maker)$('editMaterial').textContent=s.maker+'で素材を編集';
  for(const id of ['editMaterial','editLogoMaterial','modelMode','modelYaw','makeKit','kitUse'])$(id).disabled=locked;
}
async function receiveMaterial(raw,options={}){
  if(busy||exporting||playing)throw Error('MovieKitの再生や書き出しを止めてから送ってください');
  const file=uniqueMaterial(raw);
  if(!/\.(glb|svg|png|jpe?g|webp|mp4|mov|m4v|webm)$/i.test(file.name))throw Error('この素材形式はMovieKitで開けません');
  if(['logo','overlay'].includes(options.use)&&!artType(file)&&!(/\.glb$/i.test(file.name)))throw Error('動画は受け取り先にタイムラインを選んでください');
  const key=sourceKey(file);
  busy=true;stop();refresh();
  try{
    const src=await inspectInput(file);
    const replaced=options.original,used=replaced&&clips.some(c=>c.key===replaced||c.logo?.key===replaced);
    const fits=used && clips.every(c=>c.key!==replaced || (c.start<src.seconds && (c.hold||c.end<=src.seconds+.000001)));
    const overlay=!replaced && options.use==='overlay';
    const target=overlay?clips.indexOf(options.target):-1;
    if(overlay&&target<0)throw Error('指定したクリップが変更されました。MovieKitから素材選択を開き直してください');
    sources.set(key,src);
    if(fits){
      remember();
      clips=clips.map(c=>{
        const next={...c};
        if(c.key===replaced)next.key=key;
        if(c.logo?.key===replaced)next.logo={...c.logo,key};
        return next;
      });
      await seek(position,selected);resetProjectName();say('素材を差し替えました。戻すで前の版に戻れます');
      return key;
    }
    const asLogo=!replaced&&['logo','overlay'].includes(options.use);
    const only=asLogo&&!overlay;
    const period=src.still?2:clamp(src.seconds,.5,12);
    const replace=pristine && !overlay;
    remember(!overlay);
    const clip=overlay?clips[target]:newClip(key,0,src.still||only?0:src.seconds);
    if(!overlay&&(src.still||only))clip.hold=only?period:3;
    if(asLogo)clip.logo={key,only,period,offset:0,motion:src.still?'pulse':'still',size:.25,corner:only?'center':'br'};
    if(replace)clips=[];
    if(!overlay)clips.push(clip);
    const i=overlay?target:clips.length-1;
    await seek(overlay&&selected===target?position:offset(i),i);resetProjectName();
    if(asLogo)$('logoPanel').open=true;
    say(used?'編集区間より短いため、新しいクリップとして追加しました':src.name+' を受け取りました');
    return key;
  }finally{busy=false;refresh();}
}
function openMaterialTool(kit,source,use){
  let original=null,revision=source?.key;
  const target=clips[selected];
  if(source){
    original=source.originals[0];
    if(kit==='CadKit')original=new File([JSON.stringify(source.project)],'material.cadkit.json',{type:'application/json'});
  }
  KitMedia.openEditor(kit,original,async file=>{
    const key=await receiveMaterial(file,{use,target,original:revision});
    if(source)revision=key;
  }).catch(e=>say(e.message));
}
function initMaterial(){
  KitMedia.register('MovieKit',file=>receiveMaterial(file));
  $('makeKit').onclick=e=>{
    const kit=e.target.closest('[data-maker]')?.dataset.maker;
    if(kit)openMaterialTool(kit,null,$('kitUse').value);
  };
  $('editMaterial').onclick=()=>{const src=sources.get(clips[selected].key);openMaterialTool(src.maker,src);};
  $('editLogoMaterial').onclick=()=>{const src=sources.get(clips[selected].logo.key);openMaterialTool(src.maker,src);};
  function changeView(){
    const c=clips[selected];remember();
    c.view3d={mode:$('modelMode').value,yaw:Number($('modelYaw').value)};
    seek(position,selected);
  }
  $('modelMode').onchange=changeView;$('modelYaw').onchange=changeView;
}
