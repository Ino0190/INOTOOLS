// A scoped handoff keeps its original shapes with the issuing document. A reply
// contains only property changes. Scope and conflict checks use the issuer's copy.
(function(){
'use strict';
const format='bezierkit-review/1';
const groups={
  '配色':['fill','stroke','gradient','fillPat','tone','prevFill','prevStroke','prevGradient','opacity','bm'],
  '線':['width','dash','cap','join','arrow'],
  '形・位置':['nodes','subpaths','closed','shape','cornerSrc','cornerR','compound','mat','x','y','type','onPath','startOffset','pathAlign'],
  '文字':['text','cmds','size','align','vertical','letterSpacing','lineHeight','fontKey','area','boxW','boxH'],
  '名前・役割':['name','role']
};
const labels=new Map(Object.entries(groups).flatMap(([label,keys])=>keys.map(k=>[k,label])));
const same=(a,b)=>{
  if(a===b)return true;
  if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&same(a[k],b[k]));
};
const byId=rows=>new Map(rows.map(p=>[p.id,p]));
function normalizedPath(path){
  const p=clone(path);
  for(const normalize of [sanitizeShape,sanitizePrevColors,sanitizeGradient,sanitizeText,sanitizeImage,sanitizeCompound,sanitizeWarp])normalize(p);
  return p;
}
function receipt(id){
  const r=(state.reviewReceipts||[]).find(item=>item.id===id);
  if(!r)throw new Error('この原稿の受け渡しを確認できません。AIに渡した元の原稿で開いてください。');
  return r;
}
function issue(data){
  if(!data.aiScope)throw new Error('受け渡す図形またはレイヤーを指定してください');
  const allowed=new Set(data.aiScope.allowedIds),protectedIds=new Set(data.aiScope.protectedIds);
  const originals=data.paths.filter(p=>allowed.has(p.id)&&!protectedIds.has(p.id)&&!p.locked);
  const record={id:crypto.randomUUID(),originals:clone(originals)};
  state.reviewReceipts=[...(state.reviewReceipts||[]),record];
  data.reviewReceipts=[record];data.aiScope.reviewId=record.id;
  return data;
}
function proposal(){
  const r=receipt(state.aiScope?.reviewId),paths=byId(state.paths),changes=[];
  for(const base of r.originals){
    const current=paths.get(base.id);
    if(!current)throw new Error('受け渡した図形がありません: '+base.id);
    const original=normalizedPath(base),p=normalizedPath(current);
    const set={},unset=[];
    for(const key of new Set([...Object.keys(original),...Object.keys(p)])){
      if(same(original[key],p[key]))continue;
      if(!labels.has(key))throw new Error('修正案に含められない属性です: '+key);
      if(Object.hasOwn(p,key))set[key]=p[key];else unset.push(key);
    }
    if(Object.keys(set).length||unset.length)changes.push({id:p.id,set,unset});
  }
  return{format,handoff:r.id,changes};
}
function compare(reply,local){
  if(reply?.format!==format||typeof reply.handoff!=='string'||!Array.isArray(reply.changes))throw new Error('BezierKitの修正案を選んでください');
  const r=local||receipt(reply.handoff);
  if(r.applied)throw new Error('この受け渡しの修正案は採用済みです');
  const originals=byId(r.originals),paths=byId(state.paths),seen=new Set();
  const allowed=state.aiScope&&new Set(state.aiScope.allowedIds.filter(id=>!state.aiScope.protectedIds.includes(id)));
  return reply.changes.map(change=>{
    const id=change?.id,original=originals.get(id),current=paths.get(id);
    if(!original||seen.has(id)||(allowed&&!allowed.has(id)))throw new Error('範囲外または重複した図形ID: '+id);
    seen.add(id);
    if(!change.set||Array.isArray(change.set)||typeof change.set!=='object'||!Array.isArray(change.unset))throw new Error('不正な差分: '+id);
    const keys=[...Object.keys(change.set),...change.unset];
    if(!keys.length||keys.some(k=>!labels.has(k))||new Set(keys).size!==keys.length)throw new Error('変更できない属性が含まれています: '+id);
    const base=normalizedPath(original),now=current&&normalizedPath(current);
    const after=current&&same(now,base)?clone(current):clone(base);
    for(const [key,v] of Object.entries(change.set))after[key]=clone(v);
    for(const key of change.unset)delete after[key];
    BK_CMD.validateEditPath(after);
    const unchanged=current&&same(now,normalizedPath(after));
    const conflict=!current?'削除済み':current.locked?'ロック中':!same(now,base)&&!unchanged?'受け渡し後に編集済み':'';
    return{id,name:current?.name||original.name||original.text||'図形',fields:[...new Set(keys.map(k=>labels.get(k)))],
      after,conflict,unchanged};
  });
}
function replaced(paths,rows){
  const replacements=new Map(rows.map(row=>[row.id,row.after]));
  return paths.map(p=>replacements.get(p.id)||p);
}
// Export into a detached SVG. Never call restore/render or touch history while previewing.
function picture(paths){
  const live=state.paths;
  try{state.paths=clone(paths);return buildExportSvg(false);}
  finally{state.paths=live;}
}
let pending=null,urls=[];
const dialog=$('aiReviewDialog');
function clearPictures(){
  for(const id of ['reviewBefore','reviewAfter'])$(id).removeAttribute('src');
  for(const url of urls)URL.revokeObjectURL(url);urls=[];
}
function show(reply,local=null){
  $('aiReviewTitle').textContent=local?'文字色の修正案':'AIの修正案';
  pending=null;clearPictures();$('reviewChanges').replaceChildren();$('reviewApply').disabled=true;
  if(!dialog.open)dialog.showModal();
  try{
    const before=snapshot(),rows=compare(reply,local),edits=rows.filter(r=>!r.unchanged);
    const conflicts=rows.filter(r=>r.conflict);
    for(const row of rows){
      const li=document.createElement('li');li.className=row.conflict?'ng':'';
      li.textContent=row.name+' (#'+row.id+') — '+row.fields.join('、')+(row.conflict?' ／ '+row.conflict:row.unchanged?' ／ 反映済み':'');
      $('reviewChanges').appendChild(li);
    }
    const proposedPaths=replaced(state.paths,rows);
    const liveIds=new Set(state.paths.map(p=>p.id));
    for(const row of rows)if(!liveIds.has(row.id))proposedPaths.push(row.after);
    const images=[picture(state.paths),picture(proposedPaths)];
    ['reviewBefore','reviewAfter'].forEach((id,i)=>{
      const url=URL.createObjectURL(new Blob([images[i]],{type:'image/svg+xml'}));urls.push(url);$(id).src=url;
    });
    $('reviewSummary').textContent=conflicts.length?'競合 '+conflicts.length+' 件。現在の原稿から編集範囲を渡し直してください。':
      edits.length?'採用する変更は '+edits.length+' 図形です。':'採用する変更はありません。';
    if(edits.length&&!conflicts.length){pending={reply:clone(reply),before,local};$('reviewApply').disabled=false;}
  }catch(error){$('reviewSummary').textContent=error.message;}
}
function commit(recordUndo){
  if(!pending)return false;
  const {reply,before,local}=pending;
  if(snapshot()!==before){
    if(local){pending=null;$('reviewApply').disabled=true;$('reviewSummary').textContent='原稿が更新されました。文字の検査をやり直してください。';}
    else{show(reply);$('reviewSummary').prepend('原稿が更新されました。再確認してください。 ');}
    return false;
  }
  const rows=compare(reply,local);
  if(rows.some(r=>r.conflict)){show(reply,local);return false;}
  const selection=state.selectedPaths.slice(),expected=JSON.parse(before);
  expected.paths=replaced(expected.paths,rows);
  const consumed={id:reply.handoff,applied:true,originals:[]};
  if(!local)expected.reviewReceipts=expected.reviewReceipts.map(r=>r.id===reply.handoff?consumed:r);
  try{
    state.paths=replaced(state.paths,rows);
    if(!local)state.reviewReceipts=state.reviewReceipts.map(r=>r.id===reply.handoff?consumed:r);
    render();
    if(!same(JSON.parse(snapshot()),expected))throw new Error('連動する図形または文書設定にも変更が生じるため、採用できません。');
  }catch(error){
    restore(before);setSelection(selection);pending=null;$('reviewApply').disabled=true;$('reviewSummary').textContent=error.message;return false;
  }
  recordUndo(before);pending=null;dialog.close();setStatus('修正案を採用しました。取り消し1回で戻せます。');return true;
}
dialog.addEventListener('close',()=>{if(!dialog.open){pending=null;clearPictures();}});
$('reviewOpen').addEventListener('click',()=>$('reviewFile').click());
$('reviewFile').addEventListener('change',async e=>{
  const file=e.target.files[0];e.target.value='';if(!file)return;
  try{const data=JSON.parse(await file.text());show(data.reviewProposal||data);}
  catch(error){setStatus('修正案を読めません: '+error.message);}
});
$('reviewCancel').addEventListener('click',()=>dialog.close());
$('reviewApply').addEventListener('click',()=>BK_CMD.acceptReview());
function compareTextColors(fixes){
  const originals=fixes.map(f=>clone(pathById(f.params.target)));
  const changes=fixes.map(f=>({id:f.params.target,set:{fill:f.params.fill},unset:[]}));
  show({format,handoff:'contrast',changes},{id:'contrast',originals});
}
window.BK_REVIEW={issue,proposal,show:reply=>show(reply),commit,compareTextColors};
})();
