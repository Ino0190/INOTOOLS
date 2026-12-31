// ==== 波33: BK_CMD（AI が BezierKit の道具を命令で使う入口。CadKit の CK_CMD と同じ形）====
// list / describe / run / batch / guide。各命令は既存の関数（setSelection・transformSelection・pathfinder など）を呼ぶ。
// 画面を触る関数は「選択してから呼ぶ」作りなので、命令は対象を選んでから呼び、結果の選択を ref として返す。
(function(){
'use strict';
const REG=new Map();
const reg=d=>REG.set(d.id,d);
const num=(v,d)=>(v===undefined||v===null||v===''||!isFinite(+v))?d:+v;
const need=(p,k)=>{if(p[k]===undefined||p[k]===null)throw new Error('「'+k+'」が要る');return p[k];};
const HEX=/^#[0-9a-fA-F]{6}$/;
const colorOf=(v,k)=>{if(v===undefined)return undefined;if(v==='none')return'none';if(!HEX.test(String(v)))throw new Error('色「'+k+'」は #rrggbb か none で書く（'+v+'）');return String(v).toLowerCase();};
const status=()=>{try{return $('status').textContent||'';}catch(_){return'';}};
let ctx={results:[]}; // batch 中の結果（$0 用）
// ---- 参照（$名前 / $0 / id）----
function resolve1(r){
  if(typeof r==='number')return state.paths.some(p=>p.id===r)?[r]:(()=>{throw new Error('図形 id '+r+' が無い');})();
  if(typeof r==='string'){
    if(/^\$\d+$/.test(r)){const i=+r.slice(1),x=ctx.results[i];if(!x||!x.ok)throw new Error(r+' は結果が無い（'+i+'番目は未実行か失敗）');return x.refs&&x.refs.length?x.refs.slice():[x.ref];}
    if(r[0]==='$'){const nm=r.slice(1),hit=state.paths.filter(p=>p.name===nm);if(!hit.length)throw new Error('名前「'+nm+'」の図形が無い');return hit.map(p=>p.id);}
    if(/^\d+$/.test(r))return resolve1(+r);
    throw new Error('図形の指し方が読めない: '+r);}
  if(r&&typeof r==='object'&&r.ref!==undefined)return resolve1(r.ref);
  throw new Error('図形の指し方が読めない: '+JSON.stringify(r));
}
function refs(v,{optional}={}){
  if(v===undefined||v===null){if(optional)return state.selectedPaths.slice();throw new Error('対象（target）が要る');}
  const out=[];(Array.isArray(v)?v:[v]).forEach(x=>out.push(...resolve1(x)));return[...new Set(out)];}
const sel=ids=>{setSelection(ids);};
// ---- 図形を足す ----
function styleOf(p,closed){
  const st={};
  const fill=colorOf(p.fill,'fill'),stroke=colorOf(p.stroke,'stroke');
  st.fill=fill!==undefined?fill:(closed?'#d9d9d9':'none');
  st.stroke=stroke!==undefined?stroke:'#222222';
  st.width=Math.max(.1,num(p.width,st.stroke==='none'?1:2));
  if(p.opacity!==undefined&&+p.opacity<1)st.opacity=Math.max(0,+p.opacity);
  if(p.dash)st.dash=String(p.dash);
  if(p.cap&&p.cap!=='round')st.cap=p.cap;if(p.join&&p.join!=='round')st.join=p.join;
  return st;}
function addPath(o,p){
  const obj=Object.assign({id:nextId++,layerId:p.layer!==undefined?layerIdOf(p.layer):state.activeLayer},o);
  if(p.name)obj.name=String(p.name);
  if(p.role)obj.role=String(p.role);
  if(state.animation)obj.frameIndex=state.animation.currentFrame;
  ensureLayerVisible(obj.layerId);state.paths.push(obj);sel([obj.id]);return obj;}
function layerIdOf(v){const L=state.layers.find(l=>l.id===v||l.name===v);if(!L)throw new Error('レイヤー「'+v+'」が無い');return L.id;}
const outRef=o=>({ref:o.id,bbox:bb(o)});
function bb(p){const b=bboxOfPath(p);return{x:+b.l.toFixed(2),y:+b.t.toFixed(2),w:+(b.r-b.l).toFixed(2),h:+(b.b-b.t).toFixed(2)};}
// ---- 命令の登録 ----
// aiScope travels with the document: IDs are captured at handoff, not on each command.
function editableIds(scope){
  const protectedIds=new Set(scope.protectedIds),allowed=new Set(scope.allowedIds);
  return state.paths.filter(p=>allowed.has(p.id)&&!protectedIds.has(p.id)&&!p.locked).map(p=>p.id);
}
function editDocument(params){
  const data=JSON.parse(snapshot());
  if(data.aiScope){
    const alive=new Set(data.paths.map(p=>p.id));
    data.aiScope.allowedIds=data.aiScope.allowedIds.filter(id=>alive.has(id));
    data.aiScope.protectedIds=data.aiScope.protectedIds.filter(id=>alive.has(id));
  }
  const mode=params.scope||'document';
  if(!['document','selection','layer'].includes(mode))throw new Error('scope は document / selection / layer');
  if(mode!=='document'||params.protect!==undefined){
    delete data.reviewReceipts;
    const layer=mode==='layer'?layerIdOf(params.layer??state.activeLayer):null;
    const ids=mode==='selection'?state.selectedPaths:state.paths.filter(p=>layer===null||p.layerId===layer).map(p=>p.id);
    const previous=state.aiScope&&new Set(editableIds(state.aiScope));
    const allowedIds=ids.filter(id=>!previous||previous.has(id));
    const protectedIds=[...new Set([...(data.aiScope?.protectedIds||[]),...refs(params.protect??[]),...state.paths.filter(p=>p.locked).map(p=>p.id)])];
    data.aiScope={allowedIds,protectedIds};
    if(!editableIds(data.aiScope).length)throw new Error('編集を許可する図形を選んでください');
  }
  data.selectedIds=state.selectedPaths.slice();
  const images={};
  visitImages(data,(p,historical)=>{
    const image=imageStore.get(p.imgId);
    if(!image){if(historical)return;throw new Error('配置画像がありません: '+p.imgId);}
    images[p.imgId]=image.dataURL;
  });
  if(Object.keys(images).length)data.images=images;
  return data;
}
function visitImages(value,visit,historical=false){
  if(!value||typeof value!=='object')return;
  if(isImage(value)&&value.imgId!=null)visit(value,historical);
  for(const [key,child] of Object.entries(value))if(typeof child==='object')visitImages(child,visit,historical||key==='reviewReceipts');
}
function validateEditPath(p){
  if(isText(p)){
    if(typeof p.text!=='string'||!Array.isArray(p.cmds)||![p.x,p.y,p.size].every(Number.isFinite))throw new Error('文字の編集データが不正です: '+p.id);
  }else if(isImage(p)){
    if(!imageValid(p))throw new Error('配置画像の寸法が不正です: '+p.id);
  }else{
    const parts=partsOf(p);
    if(!Array.isArray(parts)||!parts.every(part=>Array.isArray(part?.nodes)&&part.nodes.every(n=>n&&[n.x,n.y,n.inX,n.inY,n.outX,n.outY].every(Number.isFinite))))throw new Error('パスの座標が不正です: '+p.id);
  }
}
function loadEditDocument(raw){
  const data=typeof raw==='string'?JSON.parse(raw):clone(raw);
  if(!Array.isArray(data?.paths)||!Array.isArray(data.layers)||!data.layers.length)throw new Error('paths と layers が必要です');
  const checkIds=rows=>{const ids=new Set();for(const row of rows){
    if(!Number.isSafeInteger(row?.id)||row.id<1||ids.has(row.id))throw new Error('不正または重複したID');
    ids.add(row.id);
  }return ids;};
  const ids=checkIds(data.paths),layers=checkIds(data.layers);
  for(const p of data.paths){
    if(!layers.has(p.layerId))throw new Error('図形の所属レイヤーが見つかりません');
    validateEditPath(p);
  }
  const validList=list=>Array.isArray(list)&&list.every(id=>ids.has(id));
  if(data.aiScope!=null&&(!validList(data.aiScope.allowedIds)||!validList(data.aiScope.protectedIds)))throw new Error('AI編集範囲のIDが不正です');
  if(data.selectedIds!==undefined&&!validList(data.selectedIds))throw new Error('選択IDが不正です');
  for(const [key,rows] of [['nextId',data.paths],['nextLayerId',data.layers]]){
    data[key]=rows.reduce((n,row)=>Math.max(n,row.id+1),Number.isSafeInteger(data[key])?Math.max(1,data[key]):1);
  }
  // Keep image IDs already referenced by Undo snapshots valid when importing another file.
  const images=[],remap=new Map();
  visitImages(data,(p,historical)=>{
    if(historical&&!data.images?.[p.imgId])return;
    if(!imageValid(p)||!Number.isSafeInteger(p.imgId)||p.imgId<1)throw new Error('配置画像のデータが不正です');
    const url=data.images?.[p.imgId];if(typeof url!=='string'||!IMG_DATAURL_OK.test(url))throw new Error('配置画像のデータがありません: '+p.imgId);
    images.push([p,url]);
  });
  const inserted=[],previousNext=nextImgId;
  try{
    for(const [p,url] of images){
      if(!remap.has(p.imgId)){
        const existing=imageStore.get(p.imgId);
        const id=existing&&existing.dataURL!==url?nextImgId++:p.imgId;
        nextImgId=Math.max(nextImgId,id+1);
        if(!imageStore.has(id)){imageStore.set(id,{dataURL:url});inserted.push(id);}
        remap.set(p.imgId,id);
      }
      p.imgId=remap.get(p.imgId);
    }
    delete data.images;
    restore(JSON.stringify(data));
    setSelection(data.selectedIds||[]);
  }catch(error){for(const id of inserted)imageStore.delete(id);nextImgId=previousNext;throw error;}
  return{count:state.paths.length,scope:state.aiScope?clone(state.aiScope):null};
}
reg({id:'doc.json',group:'doc',readonly:true,summary:'SVGと同じ編集データを整形JSONで返す。選択・レイヤーの編集範囲と保護図形を指定できる',
  params:{scope:{type:'string',desc:'document / selection / layer'},layer:{type:'ref'},protect:{type:'array',desc:'変更禁止の図形ID・$名前'}},example:{scope:'selection'},returns:'{json}',
  run(p){const data=editDocument(p);
    if(state.aiScope?.reviewId){
      try{const proposal=BK_REVIEW.proposal();if(proposal.changes.length)data.reviewProposal=proposal;}
      catch(error){data.reviewError=error.message;}
    }
    return{json:JSON.stringify(data,null,2)+'\n'};}});
reg({id:'doc.openJson',group:'doc',summary:'編集JSONを開く',params:{json:{type:'string',required:true}},example:{json:'{"paths":[],"layers":[{"id":1,"name":"背景"}]}'},returns:'{count,scope}',allowNoChange:true,
  run(p){return loadEditDocument(need(p,'json'));}});
reg({id:'selection.describe',group:'doc',readonly:true,summary:'現在の選択ID・AI編集範囲・ロック中の図形を読む',params:{},example:{},returns:'{selectedIds,scope,editableIds,lockedIds}',
  run(){return{selectedIds:state.selectedPaths.slice(),scope:state.aiScope?clone(state.aiScope):null,editableIds:state.aiScope?editableIds(state.aiScope):null,lockedIds:state.paths.filter(p=>p.locked).map(p=>p.id)};}});
const P_STYLE={role:{type:'string',desc:'図形の役割（見出し・背景など）'},fill:{type:'color',desc:'塗り #rrggbb か none'},stroke:{type:'color',desc:'線 #rrggbb か none'},width:{type:'number',desc:'線の太さ px'},opacity:{type:'number',desc:'不透明度 0〜1'},name:{type:'string',desc:'図形の名前（$名前 で後から指せる）'},layer:{type:'string|number',desc:'レイヤー名か id（省略=作業中のレイヤー）'}};
const withStyle=o=>Object.assign({},o,P_STYLE);
// doc
reg({id:'doc.new',group:'doc',allowNoChange:true,summary:'新しい白紙を作る（今の絵は消える。Undo で戻せる）',params:{w:{type:'number',default:1200,desc:'幅 px'},h:{type:'number',default:800,desc:'高さ px'},bg:{type:'string',default:'white',desc:'white|transparent（書き出しの背景）'}},example:{w:800,h:600,bg:'white'},returns:'{w,h}',
  run(p){const w=num(p.w,1200),h=num(p.h,800);restore(JSON.stringify({paths:[],layers:[{id:1,name:'レイヤー 1',visible:true}],activeLayer:1,dims:[],guides:[],art:{w,h},nextId:1,nextLayerId:2}));
    applyArtboard(w,h);const s=$('exportBg');if(s)s.value=p.bg==='transparent'?'transparent':(s.querySelector('option[value="white"]')?'white':s.options[0].value);render();return{w:ART.w,h:ART.h};}});
reg({id:'artboard.set',group:'doc',summary:'アートボード（紙）の大きさを変える',params:{w:{type:'number',required:true,desc:'幅'},h:{type:'number',required:true,desc:'高さ'}},example:{w:1024,h:768},returns:'{w,h}',
  run(p){applyArtboard(num(need(p,'w')),num(need(p,'h')));render();return{w:ART.w,h:ART.h};}});
reg({id:'doc.open',group:'doc',summary:'SVG の文字列を開く（BezierKit の作業データ入り SVG なら編集をそのまま再開。ふつうの SVG は取り込む）',params:{svg:{type:'string',required:true,desc:'SVG の文字列'}},example:{svg:'<svg …/>'},returns:'{count}',
  async run(p){const text=String(need(p,'svg')),doc=new DOMParser().parseFromString(text,'image/svg+xml'),meta=doc.getElementById('bezierkit');
    if(!meta||!meta.textContent.trim()){importGenericSvg(text,'bk-cmd.svg');if(importTextsPending)await importTextsPending;}
    else{const im=doc.getElementById('bezierkit-images');if(im&&im.textContent.trim())restoreImageStoreFromMeta(im.textContent);restore(JSON.stringify(JSON.parse(meta.textContent)));}
    return{count:state.paths.length};}});
reg({id:'doc.svg',group:'doc',readonly:true,summary:'作業データ入りの SVG を文字列で返す（doc.open で開き直せる）',params:{meta:{type:'boolean',default:true,desc:'作業データを埋め込む'}},example:{},returns:'{svg}',
  run(p){return{svg:buildExportSvg(p.meta!==false,p.bg!=='transparent'&&exportBgOpaque())};}});
reg({id:'doc.png',group:'doc',readonly:true,summary:'今の絵を PNG にして data URL で返す',params:{scale:{type:'number',default:1,desc:'倍率'},bg:{type:'string',default:'white',desc:'white|transparent'}},example:{scale:1,bg:'white'},returns:'{dataUrl,w,h}',
  async run(p){const sc=Math.max(.1,Math.min(8,num(p.scale,1))),svgText=buildExportSvg(false,p.bg!=='transparent');
    const url=URL.createObjectURL(new Blob([svgText],{type:'image/svg+xml'}));
    try{const img=await new Promise((ok,ng)=>{const i=new Image();i.onload=()=>ok(i);i.onerror=()=>ng(new Error('PNG にできなかった'));i.src=url;});
      const w=Math.round((img.naturalWidth||ART.w)*sc),h=Math.round((img.naturalHeight||ART.h)*sc),c=document.createElement('canvas');c.width=w;c.height=h;c.getContext('2d').drawImage(img,0,0,w,h);
      return{dataUrl:c.toDataURL('image/png'),w,h};}finally{URL.revokeObjectURL(url);}}});
reg({id:'doc.pptxCheck',group:'doc',readonly:true,summary:'PPTX にしたとき図形のまま／焼き込み／出ないものを数える（pptxCheck の結果）',params:{},example:{},returns:'{...}',
  run(){const keep=state.selectedPaths.slice();setSelection([]);let r;try{r=pptxCheck();}finally{setSelection(keep);}return r===undefined?{note:'pptxCheck は結果を返さない版'}:JSON.parse(JSON.stringify(r,(k,v)=>typeof v==='function'?undefined:v));}});
reg({id:'doc.describe',group:'doc',readonly:true,summary:'図形の一覧を読む（id・名前・種類・レイヤー・グループ・外接枠・塗り・線・効果の有無）。描いた結果を読み直すのに使う',params:{},example:{},returns:'{artboard,layers,count,shapes:[…]}',
  run(){const kind=p=>isText(p)?'text':isImage(p)?'image':p.clipMask?'clipMask':p.shape?p.shape.type:p.subpaths?'compound':(p.closed?'closed':'open');
    const fx=p=>['shadow','glow','innerGlow','softEdge','zig','pb','warp','apr','bm','opMask','tone','fillPat','capFx'].filter(k=>p[k]!==undefined&&p[k]!==null&&!(k==='bm'&&p.bm==='normal'));
    return{artboard:{w:ART.w,h:ART.h},layers:state.layers.map(L=>({id:L.id,name:L.name,visible:L.visible,role:L.role||null})),count:state.paths.length,
      shapes:state.paths.map(p=>({id:p.id,name:p.name||null,role:p.role||null,layerId:p.layerId,locked:!!p.locked,kind:kind(p),layer:(state.layers.find(L=>L.id===p.layerId)||{}).name,group:p.groupId||null,bbox:bb(p),fill:p.gradient?'gradient':p.fill,stroke:p.stroke,width:p.width,opacity:p.opacity===undefined?1:p.opacity,text:isText(p)?p.text:undefined,effects:fx(p)}))};}});
// shape
reg({id:'lint.contrast',group:'inspect',readonly:true,summary:'白いカード上の文字を検査し、対象ID・コントラスト比・修正候補を返す',
  params:{target:{type:'ref',desc:'文字またはカード。省略時は選択、選択なしは現在の表示範囲の全図形'}},example:{},returns:'{checked,findings:[{id,cardId,ratio,minimum,fix}]}',
  run(p){return BK_CONTRAST.inspect(p.target===undefined?undefined:refs(p.target));}});
reg({id:'shape.rect',group:'shape',summary:'四角（角丸にもできる）',params:withStyle({x:{type:'number',required:true,desc:'左上 x'},y:{type:'number',required:true,desc:'左上 y'},w:{type:'number',required:true},h:{type:'number',required:true},r:{type:'number',default:0,desc:'角の丸み R'},rot:{type:'number',default:0,desc:'回転 度'}}),example:{x:100,y:100,w:300,h:200,r:24,fill:'#f2c94c',name:'板'},returns:'{ref,bbox}',
  run(p){const w=num(need(p,'w')),h=num(need(p,'h')),sh={type:'rect',cx:num(need(p,'x'))+w/2,cy:num(need(p,'y'))+h/2,w,h,cornerR:Math.max(0,num(p.r,0)),rot:num(p.rot,0)*Math.PI/180};
    return outRef(addPath(Object.assign({nodes:rectShapeNodes(sh),closed:true,shape:sh},styleOf(p,true)),p));}});
reg({id:'shape.ellipse',group:'shape',summary:'楕円・円（中心と半径）',params:withStyle({cx:{type:'number',required:true},cy:{type:'number',required:true},rx:{type:'number',required:true},ry:{type:'number',desc:'省略=rx（円）'}}),example:{cx:300,cy:200,rx:60,fill:'#ffd54f',name:'太陽'},returns:'{ref,bbox}',
  run(p){const cx=num(need(p,'cx')),cy=num(need(p,'cy')),rx=num(need(p,'rx')),ry=num(p.ry,rx);
    return outRef(addPath(Object.assign({nodes:shapeNodes('ellipse',{x:cx-rx,y:cy-ry},{x:cx+rx,y:cy+ry},false),closed:true},styleOf(p,true)),p));}});
const reg2=(id,tool,sum,extra,ex)=>reg({id,group:'shape',summary:sum,params:withStyle(Object.assign({cx:{type:'number',required:true},cy:{type:'number',required:true},r:{type:'number',required:true,desc:'外接半径'},rot:{type:'number',default:-90,desc:'最初の頂点の向き 度（-90=真上）'}},extra)),example:ex,returns:'{ref,bbox}',
  run(p){const cx=num(need(p,'cx')),cy=num(need(p,'cy')),r=num(need(p,'r')),th=num(p.rot,-90)*Math.PI/180;let nodes,shape;
    if(tool==='polygon'){const n=Math.max(3,Math.min(24,Math.round(num(p.sides,6))));nodes=Array.from({length:n},(_,i)=>node(cx+r*Math.cos(th+i*2*Math.PI/n),cy+r*Math.sin(th+i*2*Math.PI/n)));shape=shapeFromNodes('polygon',nodes);}
    else{const pn=Math.max(3,Math.min(24,Math.round(num(p.points,5)))),ratio=Math.max(.05,Math.min(.95,num(p.ratio,.5)));nodes=Array.from({length:pn*2},(_,i)=>{const rr=i%2?r*ratio:r;return node(cx+rr*Math.cos(th+i*Math.PI/pn),cy+rr*Math.sin(th+i*Math.PI/pn));});shape=shapeFromNodes('star',nodes);}
    return outRef(addPath(Object.assign({nodes,closed:true,shape},styleOf(p,true)),p));}});
reg2('shape.polygon','polygon','正多角形',{sides:{type:'number',default:6}},{cx:200,cy:200,r:80,sides:6});
reg2('shape.star','star','星',{points:{type:'number',default:5},ratio:{type:'number',default:.5,desc:'内側の半径の比 0.05〜0.95'}},{cx:200,cy:200,r:80,points:5,fill:'#ffd54f'});
reg({id:'shape.line',group:'shape',summary:'直線（折れ線は points に点の列）',params:withStyle({x1:{type:'number'},y1:{type:'number'},x2:{type:'number'},y2:{type:'number'},points:{type:'array',desc:'[[x,y],…] の折れ線（x1..y2 の代わり）'},arrow:{type:'string',desc:'矢印 end|start|both（既存の arrow の値）'}}),example:{x1:50,y1:50,x2:300,y2:120,stroke:'#333333',width:4},returns:'{ref,bbox}',
  run(p){const pts=p.points?p.points.map(q=>node(+q[0],+q[1])):[node(num(need(p,'x1')),num(need(p,'y1'))),node(num(need(p,'x2')),num(need(p,'y2')))];if(pts.length<2)throw new Error('点が2つ以上要る');
    const o=Object.assign({nodes:pts,closed:false},styleOf(p,false));if(p.arrow)o.arrow=p.arrow;return outRef(addPath(o,p));}});
reg({id:'shape.spiral',group:'shape',summary:'渦巻き',params:withStyle({cx:{type:'number',required:true},cy:{type:'number',required:true},r:{type:'number',required:true},rot:{type:'number',default:0}}),example:{cx:200,cy:200,r:80},returns:'{ref,bbox}',
  run(p){const cx=num(need(p,'cx')),cy=num(need(p,'cy')),r=num(need(p,'r'));return outRef(addPath(Object.assign({nodes:spiralNodes({x:cx,y:cy},r,num(p.rot,0)*Math.PI/180),closed:false},styleOf(p,false)),p));}});
const toNodes=pts=>pts.map(q=>{const n=node(+q.x,+q.y);for(const k of['inX','inY','outX','outY'])if(q[k]!==undefined)n[k]=+q[k];return n;});
reg({id:'path.bezier',group:'shape',summary:'ベジェのパス。点は {x,y,inX?,inY?,outX?,outY?}（ハンドルは絶対座標。省略=角）',params:withStyle({nodes:{type:'array',required:true,desc:'点の列'},closed:{type:'boolean',default:false}}),example:{nodes:[{x:50,y:150},{x:150,y:50,inX:100,inY:50,outX:200,outY:50},{x:250,y:150}],closed:false},returns:'{ref,bbox}',
  run(p){const n=need(p,'nodes');if(!Array.isArray(n)||n.length<2)throw new Error('点が2つ以上要る');const closed=!!p.closed;return outRef(addPath(Object.assign({nodes:toNodes(n),closed},styleOf(p,closed)),p));}});
reg({id:'path.points',group:'shape',summary:'点の列をなめらかなベジェにする（鉛筆と同じ: 間引いて曲線にする）',params:withStyle({points:{type:'array',required:true,desc:'[[x,y],…]'},closed:{type:'boolean',default:false},tolerance:{type:'number',default:1.8,desc:'間引きの許容 px'}}),example:{points:[[50,150],[100,80],[150,60],[200,90],[250,150]]},returns:'{ref,bbox}',
  run(p){const raw=need(p,'points').map(q=>({x:+q[0],y:+q[1]}));if(raw.length<2)throw new Error('点が2つ以上要る');let pts=rdp(raw,num(p.tolerance,1.8));const closed=!!p.closed;
    const nodes=pts.length>=3?smoothNodes(pts,closed):pts.map(q=>node(q.x,q.y));return outRef(addPath(Object.assign({nodes,closed},styleOf(p,closed)),p));}});
reg({id:'path.svgd',group:'shape',summary:'SVG の d 文字列からパスを作る（M L C Q A Z など）',params:withStyle({d:{type:'string',required:true},x:{type:'number',default:0,desc:'ずらす量'},y:{type:'number',default:0}}),example:{d:'M10 10 L100 10 L55 90 Z',fill:'#6fcf97'},returns:'{ref,bbox}',
  run(p){const parts=parsePathD(String(need(p,'d')));if(!parts||!parts.length)throw new Error('d を読めなかった');const dx=num(p.x,0),dy=num(p.y,0);
    parts.forEach(pt=>pt.nodes.forEach(n=>{for(const k of['x','inX','outX'])n[k]+=dx;for(const k of['y','inY','outY'])n[k]+=dy;}));const closed=parts.every(q=>q.closed);
    const o=Object.assign({},styleOf(p,closed));if(parts.length===1)Object.assign(o,parts[0]);else o.subpaths=parts;return outRef(addPath(o,p));}});
// text
reg({id:'text.add',group:'text',summary:'文字を置く（フォントはアウトラインにせず文字のまま。後で text.outline で図形に）',params:withStyle({text:{type:'string',required:true},x:{type:'number',required:true,desc:'基点 x（左揃え=左端 / 中央揃え=中央）'},y:{type:'number',required:true,desc:'基点 y（1行目の基準線。文字は y より上に伸びる）'},size:{type:'number',default:80},font:{type:'string',desc:'フォントのキー（省略=今のフォント）'},align:{type:'string',default:'start',desc:'start|center|end'},vertical:{type:'boolean',default:false},letterSpacing:{type:'number'},lineHeight:{type:'number'},boxW:{type:'number',desc:'エリア内文字の枠の幅'},boxH:{type:'number',desc:'枠の高さ'}}),example:{text:'BezierKit',x:600,y:300,size:96,align:'center',fill:'#222222'},returns:'{ref,bbox}',
  async run(p){const text=String(need(p,'text'));if(!text.trim())throw new Error('文字が空');const key=p.font||currentFontKey;const fo=await ensureFont(key);
    const o={id:nextId++,type:'text',text,x:num(need(p,'x')),y:num(need(p,'y')),size:num(p.size,80),letterSpacing:num(p.letterSpacing,0),lineHeight:num(p.lineHeight,1.3),vertical:!!p.vertical,align:(p.align==='center'||p.align==='end')?p.align:'start',fontKey:key,
      fill:colorOf(p.fill,'fill')||'#222222',stroke:colorOf(p.stroke,'stroke')||'none',width:num(p.width,1),layerId:p.layer!==undefined?layerIdOf(p.layer):state.activeLayer};
    if(p.opacity!==undefined&&+p.opacity<1)o.opacity=+p.opacity;if(p.name)o.name=String(p.name);if(p.role)o.role=String(p.role);if(state.animation)o.frameIndex=state.animation.currentFrame;
    if(p.boxW){o.area=true;o.boxW=num(p.boxW);o.boxH=num(p.boxH,o.size*3);}
    o.cmds=textCmds(fo,o);ensureLayerVisible(o.layerId);state.paths.push(o);sel([o.id]);return outRef(o);}});
reg({id:'text.outline',group:'text',summary:'文字を図形（パス）にする',params:{target:{type:'ref',required:true}},example:{target:'$題'},returns:'{ref,refs}',
  run(p){const ids=refs(p.target);sel(ids);outlineSelection();return{ref:state.selectedPaths[0],refs:state.selectedPaths.slice()};}});
// style
const COLOR_KEYS=['fill','stroke'];
reg({id:'style.set',group:'style',summary:'塗り・線・太さ・不透明度・破線・線端・角・矢印・描画モードを変える',params:{target:{type:'ref',desc:'図形（省略=選択中）。配列可'},fill:{type:'color',desc:'#rrggbb か none（グラデは外れる）'},stroke:{type:'color'},width:{type:'number'},opacity:{type:'number',desc:'0〜1'},dash:{type:'string',desc:'例 "8 4"。空文字で実線'},cap:{type:'string',desc:'butt|round|square'},join:{type:'string',desc:'miter|round|bevel'},arrow:{type:'string',desc:'none|end|start|both'},bm:{type:'string',desc:'描画モード（multiply・screen など SVG の mix-blend-mode 名）'}},example:{target:'$板',fill:'#ff0000',width:3},returns:'{refs}',
  run(p){const ids=refs(p.target,{optional:true});if(!ids.length)throw new Error('対象が無い');
    ids.forEach(id=>{const q=pathById(id);
      if(p.fill!==undefined){const c=colorOf(p.fill,'fill');if(!isText(q)||c!=='none'){q.fill=c;delete q.gradient;delete q.fillPat;delete q.tone;delete q.prevFill;delete q.prevGradient;}}
      if(p.stroke!==undefined){q.stroke=colorOf(p.stroke,'stroke');delete q.prevStroke;}
      if(p.width!==undefined)q.width=Math.max(.1,num(p.width,1));
      if(p.opacity!==undefined){const o=Math.max(0,Math.min(1,+p.opacity));if(o>=1)delete q.opacity;else q.opacity=o;}
      if(p.dash!==undefined){if(p.dash)q.dash=String(p.dash);else delete q.dash;}
      if(p.cap!==undefined){if(p.cap==='round')delete q.cap;else q.cap=p.cap;}
      if(p.join!==undefined){if(p.join==='round')delete q.join;else q.join=p.join;}
      if(p.arrow!==undefined){if(p.arrow==='none')delete q.arrow;else q.arrow=p.arrow;}
      if(p.bm!==undefined){if(p.bm==='normal')delete q.bm;else q.bm=p.bm;}});
    render();return{refs:ids};}});
const gradStopsParam=(g,stops)=>{if(stops&&stops.length>1){const st=stops.map(s=>[Math.max(0,Math.min(1,+s.pos)),colorOf(s.color,'color'),s.alpha===undefined?1:+s.alpha]);writeGradStops(g,st);}};
reg({id:'fill.gradient',group:'style',summary:'グラデーション（直線・放射）。2色か分岐点 stops で指定',params:{target:{type:'ref'},type:{type:'string',default:'linear',desc:'linear|radial'},c1:{type:'color',default:'#ffffff'},c2:{type:'color',default:'#000000'},angle:{type:'number',default:0,desc:'直線の向き 度（0=左→右、90=上→下）'},stops:{type:'array',desc:'[{pos:0〜1,color}] 分岐点（c1,c2 の代わり。2つ以上）'},cx:{type:'number',desc:'放射の中心 0〜100%'},cy:{type:'number'},r:{type:'number',desc:'放射の半径 %'}},example:{target:'$板',c1:'#ff9a9e',c2:'#fad0c4',angle:90},returns:'{refs}',
  run(p){const ids=refs(p.target,{optional:true});if(!ids.length)throw new Error('対象が無い');
    ids.forEach(id=>{const q=pathById(id);if(isImage(q))return;const g={c1:colorOf(p.c1,'c1')||'#ffffff',c2:colorOf(p.c2,'c2')||'#000000',angle:num(p.angle,0)};
      if(p.type==='radial'){g.type='radial';const rv=gradRadialPanelVals();Object.assign(g,rv);if(p.cx!==undefined)g.cx=+p.cx;if(p.cy!==undefined)g.cy=+p.cy;if(p.r!==undefined)g.r=+p.r;}
      gradStopsParam(g,p.stops);q.gradient=g;q.fill=g.c1;});render();return{refs:ids};}});
// edit
reg({id:'move',group:'edit',summary:'図形を平行移動する。文字は編集可能なまま',params:{target:{type:'ref'},dx:{type:'number'},dy:{type:'number'}},example:{target:'$題',dx:12,dy:0},returns:'{refs}',allowNoChange:true,
  run(p){const dx=p.dx??0,dy=p.dy??0;if(![dx,dy].every(Number.isFinite))throw new Error('dx・dy は数値');
    const ids=refs(p.target,{optional:true});if(!ids.length)throw new Error('対象が無い');sel(ids);nudgeSelection(dx,dy);return{refs:ids};}});
reg({id:'text.set',group:'text',summary:'既存の文字列を置き換える。書体・文字サイズ・配置を維持する',params:{target:{type:'ref'},text:{type:'string',required:true}},example:{target:'$題',text:'出荷済み'},returns:'{refs}',allowNoChange:true,
  async run(p){const ids=refs(p.target,{optional:true}),value=need(p,'text');
    if(!ids.length||ids.some(id=>!isText(pathById(id))))throw new Error('文字図形を指定してください');
    if(typeof value!=='string'||!value.trim())throw new Error('文字が空です');
    sel(ids);await relayoutSelectedText(t=>{t.text=value;});
    if(ids.some(id=>pathById(id).text!==value))throw new Error('文字のフォントを読み込めません');
    return{refs:ids};}});
reg({id:'path.editNode',group:'edit',summary:'既存パスのアンカーまたはハンドルを絶対座標で編集',params:{target:{type:'ref'},part:{type:'number',default:0},index:{type:'number',required:true},x:{type:'number'},y:{type:'number'},inX:{type:'number'},inY:{type:'number'},outX:{type:'number'},outY:{type:'number'}},example:{target:'$矢印',index:1,x:120,y:40},returns:'{ref}',allowNoChange:true,
  run(p){const ids=refs(p.target,{optional:true}),path=pathById(ids[0]),i=need(p,'index'),k=p.part??0;
    if(ids.length!==1||isText(path)||isImage(path)||path.conn)throw new Error('通常のパスを1つ指定してください');
    const part=partsOf(path)[k],n=part?.nodes?.[i];
    if(!Number.isInteger(i)||!Number.isInteger(k)||!n)throw new Error('アンカーがありません');
    const keys=['x','y','inX','inY','outX','outY'].filter(key=>p[key]!==undefined);
    if(!keys.length||keys.some(key=>!Number.isFinite(p[key])))throw new Error('座標には数値を指定してください');
    prepareAnchorEdit(path,part);translateAnchor(n,{...n},(p.x??n.x)-n.x,(p.y??n.y)-n.y);
    for(const key of keys)n[key]=p[key];dimKey='';render();return{ref:path.id};}});
reg({id:'role.set',group:'edit',summary:'図形に役割（背景・見出し等）を記録する',params:{target:{type:'ref'},role:{type:'string',required:true}},example:{target:'$題',role:'見出し'},returns:'{refs}',allowNoChange:true,
  run(p){const ids=refs(p.target,{optional:true});if(!ids.length||typeof p.role!=='string')throw new Error('図形と役割を指定してください');for(const id of ids)pathById(id).role=p.role;return{refs:ids};}});
reg({id:'transform',group:'edit',summary:'移動・回転・拡縮・反転・シアー（中心は cx,cy。省略=選んだ図形の中心）。文字はアウトライン化される',params:{target:{type:'ref'},dx:{type:'number'},dy:{type:'number'},rotate:{type:'number',desc:'度（時計回り）'},scale:{type:'number',desc:'倍率（1=そのまま）'},sx:{type:'number'},sy:{type:'number'},flipH:{type:'boolean'},flipV:{type:'boolean'},shearX:{type:'number',desc:'度'},shearY:{type:'number',desc:'度'},cx:{type:'number'},cy:{type:'number'}},example:{target:'$板',rotate:15,dx:40},returns:'{refs}',
  run(p){const ids=refs(p.target,{optional:true});if(!ids.length)throw new Error('対象が無い');sel(ids);
    const c=selectionBBox(),cx=num(p.cx,c.cx),cy=num(p.cy,c.cy);let sx=num(p.sx,num(p.scale,1)),sy=num(p.sy,num(p.scale,1));if(p.flipH)sx=-sx;if(p.flipV)sy=-sy;
    const r=num(p.rotate,0)*Math.PI/180;let m=mat(1,0,0,1,0,0);
    const mul=n=>{m=matMul(n,m);};
    mul(mat(sx,0,0,sy,0,0));if(p.shearX||p.shearY)mul(mat(1,Math.tan(num(p.shearY,0)*Math.PI/180),Math.tan(num(p.shearX,0)*Math.PI/180),1,0,0));mul(mat(Math.cos(r),Math.sin(r),-Math.sin(r),Math.cos(r),0,0));
    m=around(cx,cy,m);m=matMul(mat(1,0,0,1,num(p.dx,0),num(p.dy,0)),m);
    const cp=$('copyTransform'),was=cp&&cp.checked;if(cp)cp.checked=false;try{transformSelection(m);}finally{if(cp)cp.checked=was;}
    return{refs:state.selectedPaths.slice()};}});
reg({id:'align',group:'edit',summary:'整列・等間隔。mode: l|ch|r|t|cv|b（左・中央・右・上・中・下）、distributeH|distributeV（等間隔）',params:{target:{type:'ref',desc:'2つ以上'},mode:{type:'string',required:true}},example:{target:['$a','$b'],mode:'ch'},returns:'{refs}',
  run(p){const ids=refs(p.target);sel(ids);const m=need(p,'mode');if(m==='distributeH')distributeSelection(true);else if(m==='distributeV')distributeSelection(false);else if(['l','ch','r','t','cv','b'].includes(m))alignSelection(m);else throw new Error('mode が読めない: '+m);return{refs:ids};}});
reg({id:'order',group:'edit',summary:'重ね順。mode: front|back|forward|backward',params:{target:{type:'ref'},mode:{type:'string',required:true}},example:{target:'$板',mode:'back'},returns:'{refs}',
  run(p){const ids=refs(p.target,{optional:true});sel(ids);const mm={front:'front',back:'back',forward:'fwd',backward:'bwd'}[need(p,'mode')];if(!mm)throw new Error('mode は front|back|forward|backward');reorderSelection(mm);return{refs:ids};}});
reg({id:'group',group:'edit',summary:'グループにする',params:{target:{type:'ref',desc:'2つ以上'},name:{type:'string'}},example:{target:['$a','$b']},returns:'{refs,groupId}',
  run(p){const ids=refs(p.target);sel(ids);groupSelection();const g=pathById(ids[0]).groupId;if(p.name)ids.forEach(i=>{pathById(i).groupName=String(p.name);});return{refs:ids,groupId:g};}});
reg({id:'ungroup',group:'edit',summary:'グループを解除',params:{target:{type:'ref'}},example:{target:'$a'},returns:'{refs}',run(p){const ids=refs(p.target,{optional:true});sel(ids);ungroupSelection();return{refs:ids};}});
reg({id:'layer.add',group:'edit',summary:'レイヤーを足して作業中にする',params:{name:{type:'string'},role:{type:'string'}},example:{name:'背景'},returns:'{id,name}',
  run(p){addLayer();const L=state.layers.find(l=>l.id===state.activeLayer);if(p.name)L.name=String(p.name);if(p.role!==undefined)L.role=String(p.role);layerSig='';renderLayers();return{id:L.id,name:L.name};}});
reg({id:'layer.set',group:'edit',summary:'レイヤーの名前・表示を変える／作業中にする',params:{layer:{type:'string|number',required:true},name:{type:'string'},role:{type:'string'},visible:{type:'boolean'},active:{type:'boolean'}},example:{layer:'レイヤー 1',visible:false},returns:'{id,name,visible}',
  run(p){const L=state.layers.find(l=>l.id===layerIdOf(need(p,'layer')));if(p.name)L.name=String(p.name);if(p.role!==undefined)L.role=String(p.role);if(p.visible!==undefined)L.visible=!!p.visible;if(p.active)state.activeLayer=L.id;layerSig='';renderLayers();render();return{id:L.id,name:L.name,visible:L.visible};}});
reg({id:'layer.move',group:'edit',summary:'図形を別のレイヤーへ移す',params:{target:{type:'ref'},layer:{type:'string|number',required:true}},example:{target:'$板',layer:'背景'},returns:'{refs}',
  run(p){const ids=refs(p.target,{optional:true}),lid=layerIdOf(need(p,'layer'));ids.forEach(i=>{pathById(i).layerId=lid;});ensureLayerVisible(lid);layerSig='';render();return{refs:ids};}});
reg({id:'delete',group:'edit',summary:'図形を消す',params:{target:{type:'ref'}},example:{target:'$板'},returns:'{deleted}',run(p){const ids=refs(p.target,{optional:true});sel(ids);deleteSelection();return{deleted:ids};}});
reg({id:'duplicate',group:'edit',summary:'複製（dx,dy ずらす。省略=同じ位置）',params:{target:{type:'ref'},dx:{type:'number',default:0},dy:{type:'number',default:0},name:{type:'string'}},example:{target:'$板',dx:40},returns:'{ref,refs}',
  run(p){const ids=refs(p.target,{optional:true});sel(ids);duplicateSelection(num(p.dx,0),num(p.dy,0));const n=state.selectedPaths.slice();n.forEach(i=>{delete pathById(i).name;});if(p.name&&n.length)pathById(n[0]).name=String(p.name);return{ref:n[0],refs:n};}});
reg({id:'name',group:'edit',summary:'図形に名前を付ける（$名前 で指せる）',params:{target:{type:'ref',required:true},name:{type:'string',required:true}},example:{target:'$0',name:'雲'},returns:'{ref}',
  run(p){const ids=refs(p.target);const n=String(need(p,'name'));ids.forEach((i,k)=>{pathById(i).name=ids.length>1?n+(k+1):n;});render();return{ref:ids[0]};}});
reg({id:'offset',group:'edit',summary:'パスのオフセット（太らせる＋/細らせる−）',params:{target:{type:'ref'},delta:{type:'number',required:true,desc:'px'}},example:{target:'$板',delta:6},returns:'{refs}',
  run(p){const ids=refs(p.target,{optional:true});sel(ids);offsetSelection(num(need(p,'delta')),true);return{refs:state.selectedPaths.slice()};}});
reg({id:'outlineStroke',group:'edit',summary:'線をアウトライン（塗りの図形）にする',params:{target:{type:'ref'}},example:{target:'$線'},returns:'{refs}',run(p){const ids=refs(p.target,{optional:true});sel(ids);strokeOutlineSelection();return{refs:state.selectedPaths.slice()};}});
reg({id:'simplify',group:'edit',summary:'点を減らして単純にする',params:{target:{type:'ref'}},example:{target:'$線'},returns:'{refs}',run(p){const ids=refs(p.target,{optional:true});sel(ids);simplifySelection();return{refs:state.selectedPaths.slice()};}});
// combine
const pfCmd=(mode,min)=>reg({id:'pathfinder.'+mode,group:'combine',summary:{union:'合体',subtract:'型抜き（最背面の図形から、前の図形を引く）',intersect:'交差',exclude:'中マド',divide:'分割',trim:'刈り込み',merge:'合流',crop:'切り抜き（最前面の形で）',outline:'アウトライン',minusBack:'背面で型抜き'}[mode],
  params:{target:{type:'ref',required:true,desc:'図形（重ね順で処理。'+min+'つ以上）'},live:{type:'boolean',default:false,desc:'複合シェイプにする（union/subtract/intersect/exclude のみ）'},name:{type:'string'}},example:{target:['$a','$b'],name:'合体'},returns:'{ref,refs}',
  run(p){const ids=refs(p.target);sel(ids);if(['union','subtract','intersect','exclude'].includes(mode))booleanOp(mode,!!p.live);else pathfinder(mode);
    const out=state.selectedPaths.slice();if(!out.length||out.some(i=>ids.includes(i)&&out.length===ids.length&&false))throw new Error('結果が空');if(p.name&&out.length)pathById(out[0]).name=String(p.name);return{ref:out[0],refs:out};}});
['union','subtract','intersect','exclude'].forEach(m=>pfCmd(m,2));['divide','trim','merge','crop','outline','minusBack'].forEach(m=>pfCmd(m,m==='divide'||m==='outline'?1:2));
reg({id:'pathfinder',group:'combine',summary:'パスファインダー（mode: union|subtract|intersect|exclude|divide|trim|merge|crop|outline|minusBack）',params:{mode:{type:'string',required:true},target:{type:'ref',required:true},live:{type:'boolean'},name:{type:'string'}},example:{mode:'union',target:['$a','$b'],name:'雲'},returns:'{ref,refs}',
  run(p){const m=need(p,'mode'),d=REG.get('pathfinder.'+m);if(!d)throw new Error('mode が読めない: '+m);return d.run(p);}});
reg({id:'clip',group:'combine',summary:'クリッピングマスク（target の最前面の図形で、ほかを切り抜く）',params:{target:{type:'ref',required:true,desc:'中身…＋マスクの形（最前面）'}},example:{target:['$絵','$窓']},returns:'{refs}',
  run(p){const ids=refs(p.target);sel(ids);makeClipMask();return{refs:state.selectedPaths.slice()};}});
// export（ファイルにせず中身を返す）
const b64=u8=>{let s='';for(let i=0;i<u8.length;i+=0x8000)s+=String.fromCharCode.apply(null,u8.subarray(i,i+0x8000));return btoa(s);};
const lat1=t=>{const u=new Uint8Array(t.length);for(let i=0;i<t.length;i++){const c=t.charCodeAt(i);u[i]=c<256?c:63;}return u;};
reg({id:'export.pptx',group:'export',readonly:true,summary:'PPTX にして base64 で返す（アートボード1枚=スライド1枚）',params:{},example:{},returns:'{base64,bytes,slides}',
  async run(){const r=buildPptxBlob({...pptxOptions(),selectionOnly:false}),u=new Uint8Array(await r.blob.arrayBuffer());return{base64:b64(u),bytes:u.length,slides:r.slides};}});
reg({id:'export.pdf',group:'export',readonly:true,summary:'PDF にして base64 で返す',params:{},example:{},returns:'{base64,bytes,pages}',
  async run(){const opt={...pptxOptions(),selectionOnly:false};await preparePdfImages(pptxTargets({...opt,textBox:false,keepClip:true}).filter(isImage).map(p=>p.imgId));const r=buildPdf(opt),u=pdfBytes(r.text);return{base64:b64(u),bytes:u.length,pages:r.pages};}});
reg({id:'export.eps',group:'export',readonly:true,summary:'EPS の文字列を返す',params:{},example:{},returns:'{text}',run(){const r=buildEps();return{text:r.text,lost:r.lost};}});
reg({id:'export.ai8',group:'export',readonly:true,summary:'Illustrator 8 形式（.ai）にして base64 で返す',params:{},example:{},returns:'{base64,bytes}',run(){const r=buildAi8(),u=lat1(r.text);return{base64:b64(u),bytes:u.length};}});

// ---- 画面の欄を読む関数を、欄に値を入れて呼ぶ（呼んだら欄を元に戻す。UIの動きは変えない）----
function withUi(map,fn){const back=[];for(const[id,v]of Object.entries(map)){const e=$(id);if(!e||v===undefined)continue;if(e.type==='checkbox'){back.push([e,'checked',e.checked]);e.checked=!!v;}else{back.push([e,'value',e.value]);e.value=v;}}
  try{return fn();}finally{back.forEach(([e,k,o])=>{e[k]=o;});}}
const targets1=(p,fn)=>{const ids=refs(p.target,{optional:true});if(!ids.length)throw new Error('対象が無い');ids.forEach(i=>fn(pathById(i),i));render();return{refs:ids};};
reg({id:'fill.pattern',group:'style',summary:'塗りを柄（パターン）にする。id: plib:dots 水玉 / plib:stripe しま / plib:grid 格子 / plib:check 市松 / plib:brick れんが（自分で作った柄の id も可）。柄の色は塗りの色',params:{target:{type:'ref'},id:{type:'string',required:true},scale:{type:'number',default:100,desc:'%'},angle:{type:'number',default:0},color:{type:'color',desc:'柄の色（塗りの色）'}},example:{target:'$板',id:'plib:stripe',color:'#ff6b6b'},returns:'{refs}',
  run(p){const id=need(p,'id');if(!patternById(id))throw new Error('柄「'+id+'」が無い。'+patternList().map(x=>x.id).join(' / '));
    return targets1(p,q=>{if(p.color)q.fill=colorOf(p.color,'color');if(!q.fill||q.fill==='none')q.fill='#121212';delete q.gradient;delete q.tone;delete q.mesh;q.fillPat={id,scale:num(p.scale,100),angle:num(p.angle,0),tint:true};});}});
reg({id:'fill.tone',group:'style',summary:'塗りをトーン（網点・グラデ網・砂目・線）にする。点や線の色は塗りの色',params:{target:{type:'ref'},kind:{type:'string',default:'dot',desc:'dot|grad|sand|line'},lpi:{type:'number',default:60},density:{type:'number',default:30,desc:'濃度 0〜100'},density2:{type:'number',default:80,desc:'grad の終わりの濃度'},angle:{type:'number',default:45},dir:{type:'number',default:0,desc:'grad の向き'},seed:{type:'number',default:1},color:{type:'color'}},example:{target:'$板',kind:'dot',lpi:40,density:35,color:'#222222'},returns:'{refs}',
  run(p){return targets1(p,q=>{if(p.color)q.fill=colorOf(p.color,'color');if(!q.fill||q.fill==='none')q.fill='#121212';delete q.gradient;delete q.fillPat;delete q.mesh;q.tone=toneNorm(p);});}});
reg({id:'fill.mesh',group:'style',summary:'グラデーションメッシュ（閉じた単純なパス1つに格子の色面）',params:{target:{type:'ref'},rows:{type:'number',default:3},cols:{type:'number',default:3},look:{type:'string',default:'flat',desc:'flat など（パネルの「見た目」の値）'},bright:{type:'number',default:0}},example:{target:'$板',rows:3,cols:3},returns:'{refs}',
  run(p){const ids=refs(p.target,{optional:true});let n=0;ids.forEach(i=>{if(meshMakeOn(pathById(i),Math.max(1,Math.round(num(p.rows,3))),Math.max(1,Math.round(num(p.cols,3))),p.look||'flat',num(p.bright,0)))n++;});if(!n)throw new Error('メッシュにできる図形が無い（閉じた単純なパスだけ）');render();return{refs:ids};}});
reg({id:'effect.set',group:'style',summary:'効果。shadow 影 / glow 光彩 / innerGlow 内側の光彩 / softEdge ぼかし輪郭 / zig うねり / pb パンク膨張。各 null で外す',params:{target:{type:'ref'},shadow:{type:'object|null',desc:'{dist,dir,blur,color,alpha(0〜1)}'},glow:{type:'object|null',desc:'{r,color,alpha}'},innerGlow:{type:'object|null',desc:'{r,color,alpha}'},softEdge:{type:'number|null',desc:'ぼかしの半径 px'},zig:{type:'object|null',desc:'{kind:wave|zigzag|rough,amp,len}'},pb:{type:'number|null',desc:'-200〜200'}},example:{target:'$板',shadow:{dist:8,dir:45,blur:6,color:'#000000',alpha:.4}},returns:'{refs}',
  run(p){return targets1(p,q=>{const set=(k,v)=>{if(v===null||v===false||v===0)delete q[k];else q[k]=v;};
    if(p.shadow!==undefined)set('shadow',p.shadow&&{dist:num(p.shadow.dist,6),dir:num(p.shadow.dir,45),blur:num(p.shadow.blur,6),color:colorOf(p.shadow.color,'color')||'#121212',alpha:Math.max(0,Math.min(1,num(p.shadow.alpha,.4)))});
    if(p.glow!==undefined)set('glow',p.glow&&{r:Math.max(1,num(p.glow.r,8)),color:colorOf(p.glow.color,'color')||'#ffd54f',alpha:Math.max(0,Math.min(1,num(p.glow.alpha,.6)))});
    if(p.innerGlow!==undefined)set('innerGlow',p.innerGlow&&{color:colorOf(p.innerGlow.color,'color')||'#ffffff',r:Math.max(1,num(p.innerGlow.r,10)),alpha:Math.max(0,Math.min(1,num(p.innerGlow.alpha,.6))),src:p.innerGlow.src||'edge'});
    if(p.softEdge!==undefined)set('softEdge',p.softEdge&&Math.max(0,+p.softEdge));
    if(p.zig!==undefined){if(!p.zig||p.zig.kind==='none')delete q.zig;else{const k=p.zig.kind||'wave';q.zig={kind:k,amp:Math.max(.5,num(p.zig.amp,6)),len:Math.max(2,num(p.zig.len,24))};if(k==='rough')q.zig.seed=zigSeedFor(q);}}
    if(p.pb!==undefined&&!isText(q))set('pb',p.pb&&Math.max(-200,Math.min(200,+p.pb)));});}});
reg({id:'brush.apply',group:'style',summary:'線にブラシを付ける（id を省略か null で外す）。id は lib:c-round など。一覧は brush.list の結果',params:{target:{type:'ref'},id:{type:'string|null'},scale:{type:'number',default:100,desc:'%'}},example:{target:'$線',id:'lib:c-flat'},returns:'{refs}',
  run(p){const ids=refs(p.target,{optional:true});if(!ids.length)throw new Error('対象が無い');if(p.id&&!brushById(p.id))throw new Error('ブラシ「'+p.id+'」が無い。'+BRUSH_LIB.map(b=>b.id).join(' / '));
    sel(ids);withUi({brushScale:p.scale===undefined?undefined:num(p.scale,100)},()=>applyBrushToSelection(p.id||null));return{refs:ids};}});
reg({id:'width.points',group:'style',summary:'線幅ツールの幅ポイント（線の途中の太さ）。points は [{u:0〜1(線の長さの位置),w:太さ px,part?}]',params:{target:{type:'ref'},points:{type:'array',required:true}},example:{target:'$線',points:[{u:0,w:2},{u:.5,w:14},{u:1,w:2}]},returns:'{refs}',
  run(p){const pts=need(p,'points').map(x=>({part:Math.round(num(x.part,0)),u:Math.max(0,Math.min(1,num(x.u,0))),w:Math.max(.1,num(x.w,2))}));return targets1(p,q=>{if(isText(q)||isImage(q))return;q.widthPts=pts.map(x=>({...x}));});}});
reg({id:'appearance.add',group:'style',summary:'アピアランス（塗り・線を重ねる）。kind: fill|stroke。下から上へ積まれる',params:{target:{type:'ref'},kind:{type:'string',required:true,desc:'fill|stroke'},color:{type:'color'},w:{type:'number',desc:'stroke の太さ'},o:{type:'number',default:1,desc:'不透明度'},dx:{type:'number',default:0},dy:{type:'number',default:0},dash:{type:'string'}},example:{target:'$板',kind:'stroke',color:'#ffffff',w:12},returns:'{refs}',
  run(p){const k=need(p,'kind');if(k!=='fill'&&k!=='stroke')throw new Error('kind は fill か stroke');return targets1(p,q=>{if(isText(q)||isImage(q))return;if(!Array.isArray(q.apr)||!q.apr.length)q.apr=[{k:'base'}];
    const it=k==='stroke'?{k:'stroke',c:colorOf(p.color,'color')||'#ffffff',w:Math.max(.1,num(p.w,Math.max(6,Math.round((q.width||1)*3+4)))),o:num(p.o,1),dx:num(p.dx,0),dy:num(p.dy,0)}:{k:'fill',c:colorOf(p.color,'color')||'#94a3b8',o:num(p.o,1),dx:num(p.dx,0),dy:num(p.dy,0)};
    if(p.dash&&k==='stroke')it.dash=String(p.dash);q.apr.push(it);});}});
reg({id:'swatch.add',group:'style',summary:'グローバルカラーを作る（図形の塗りか線の色から）。名前を付けられる。CMYK・特色は起こさない（残り）',params:{target:{type:'ref'},kind:{type:'string',default:'fill',desc:'fill|stroke'},name:{type:'string'}},example:{target:'$板',kind:'fill',name:'空色'},returns:'{swatch}',
  run(p){const ids=refs(p.target,{optional:true});sel(ids);createSwatch(p.kind==='stroke'?'stroke':'fill');const sw=state.swatches&&state.swatches[state.swatches.length-1];if(!sw)throw new Error('グローバルカラーを作れなかった（単色の塗り・線の図形を選ぶ）');if(p.name)sw.name=String(p.name).slice(0,40);render();return{swatch:{id:sw.id,name:sw.name,color:sw.color}};}});
reg({id:'tidy',group:'edit',summary:'整える（水平垂直に吸着・同じ長さ・左右対称・角・なめらか・単純化）',params:{target:{type:'ref'},snapHV:{type:'boolean',default:true},equal:{type:'boolean',default:false},sym:{type:'boolean',default:false},corner:{type:'boolean',default:false},smooth:{type:'boolean',default:false},simplify:{type:'boolean',default:false},strength:{type:'number',default:50}},example:{target:'$線'},returns:'{refs}',
  run(p){const o={snapHV:p.snapHV!==false,equal:!!p.equal,sym:!!p.sym,corner:!!p.corner,smooth:!!p.smooth,simplify:!!p.simplify,strength:num(p.strength,50)};return targets1(p,q=>{if(isText(q)||isImage(q))return;tidyApplyToPath(q,o);});}});
// combine の残り
reg({id:'blend',group:'combine',summary:'ブレンド（2つの図形の間を steps 段で補間）',params:{target:{type:'ref',required:true,desc:'2つ'},steps:{type:'number',default:6}},example:{target:['$a','$b'],steps:8},returns:'{refs}',
  run(p){const ids=refs(p.target);if(ids.length!==2)throw new Error('ブレンドは図形を2つ');sel(ids);withUi({blendSteps:Math.max(1,Math.min(60,Math.round(num(p.steps,6))))},()=>blendSelection());return{refs:state.selectedPaths.slice()};}});
reg({id:'opmask',group:'combine',summary:'不透明マスク（target の最前面の図形の明るさで、ほかの透け方を決める。白=見える・黒=透明）',params:{target:{type:'ref',required:true},invert:{type:'boolean',default:false},clip:{type:'boolean',default:true}},example:{target:['$絵','$ぼかし円']},returns:'{refs}',
  run(p){const ids=refs(p.target);sel(ids);withUi({opmInv:!!p.invert,opmClip:p.clip!==false},()=>bk28OpmMake());return{refs:state.selectedPaths.slice()};}});
reg({id:'warp',group:'combine',summary:'ワープ（形をゆがめる）。style: '+'arc|arc_lower|arc_upper|arch|bulge|shell_lower|shell_upper|flag|wave|…（WARP_STYLES）',params:{target:{type:'ref'},style:{type:'string',default:'arc'},axis:{type:'string',default:'h',desc:'h|v'},bend:{type:'number',default:50,desc:'-100〜100'},dh:{type:'number',default:0},dv:{type:'number',default:0}},example:{target:'$文字',style:'arc',bend:40},returns:'{refs}',
  run(p){const ids=refs(p.target,{optional:true});if(p.style&&WARP_STYLES.indexOf(p.style)<0)throw new Error('style は '+WARP_STYLES.join('|'));sel(ids);withUi({warpStyle:p.style||'arc',warpAxis:p.axis==='v'?'v':'h',warpBend:num(p.bend,50),warpDh:num(p.dh,0),warpDv:num(p.dv,0)},()=>doWarp(true));return{refs:state.selectedPaths.slice()};}});
reg({id:'repeat',group:'combine',summary:'ライブの繰り返し。kind: radial（円く: n,r）| grid（cols,rows,gap）| mirror（axis v|h,gap）。元を直すと並びが追従する',params:{target:{type:'ref'},kind:{type:'string',default:'radial'},n:{type:'number',default:8},r:{type:'number',default:150},cols:{type:'number',default:3},rows:{type:'number',default:2},gap:{type:'number',default:20},axis:{type:'string',default:'v'}},example:{target:'$花びら',kind:'radial',n:8,r:60},returns:'{refs,repeat}',
  run(p){const ids=refs(p.target,{optional:true});sel(ids);const kind=p.kind||'radial';if(!['radial','grid','mirror'].includes(kind))throw new Error('kind は radial|grid|mirror');
    withUi({rptKind:kind,rptN:p.n,rptR:p.r,rptCols:p.cols,rptRows:p.rows,rptGap:p.gap,rptMGap:p.gap,rptAxis:p.axis},()=>makeRepeat());const rp=state.repeats&&state.repeats[state.repeats.length-1];return{refs:ids,repeat:rp&&{id:rp.id,kind:rp.kind,prm:rp.prm,copies:state.paths.filter(q=>q.rptOf===rp.id).length}};}});
reg({id:'symbol.make',group:'combine',summary:'図形をシンボルにする',params:{target:{type:'ref'},name:{type:'string'}},example:{target:['$a','$b'],name:'花'},returns:'{symbol,refs}',
  run(p){const ids=refs(p.target,{optional:true});sel(ids);makeSymbol();const sy=state.symbols[state.symbols.length-1];if(!sy)throw new Error('シンボルにできなかった');if(p.name)sy.name=String(p.name).slice(0,40);return{symbol:sy.id,refs:state.selectedPaths.slice(),ref:state.selectedPaths[0]};}});
reg({id:'symbol.place',group:'combine',summary:'シンボルを置く（x,y は左上）。同じシンボルを直すと全部追従する',params:{symbol:{type:'number|string',required:true,desc:'symbol.make の symbol（id か名前）'},x:{type:'number',default:0},y:{type:'number',default:0},name:{type:'string'}},example:{symbol:1,x:300,y:200},returns:'{ref,refs}',
  run(p){const key=need(p,'symbol'),sym=(state.symbols||[]).find(s=>s.id===key||s.name===key);if(!sym)throw new Error('シンボル「'+key+'」が無い');
    const ps=placeSymbolPaths(sym,{a:1,b:0,c:0,d:1,e:num(p.x,0),f:num(p.y,0)},newInstId(),{layerId:state.activeLayer,groupId:newGroupId(),frameIndex:state.animation?state.animation.currentFrame:null});
    state.paths.push(...ps);if(p.name)ps[0].name=String(p.name);setSelection(ps.map(q=>q.id));return{ref:ps[0].id,refs:ps.map(q=>q.id)};}});
reg({id:'brush.list',group:'style',readonly:true,summary:'使えるブラシ・柄の一覧',params:{},example:{},returns:'{brushes,patterns}',run(){return{brushes:[...BRUSH_LIB,...(state.brushes||[])].map(b=>({id:b.id,name:b.name,type:b.type})),patterns:patternList().map(x=>({id:x.id,name:x.name}))};}});

// ---- 実行 ----
['order','tidy','layer.set','layer.move','style.set','name','effect.set','simplify','fill.pattern','fill.tone','width.points'].forEach(i=>{if(REG.get(i))REG.get(i).allowNoChange=true;}); // すでにその値なら「変わらない」のは失敗でない
function pushOnce(pre){recordHistory(pre);undoStack.push(pre);if(undoStack.length>50)undoStack.shift();redoStack.length=0;updateUndo();}
const scopedEdits=new Set(['move','transform','align','style.set','fill.gradient','text.set','path.editNode','role.set','name']);
function verifyScopedEdit(before,after,allowed){
  const {paths:oldPaths,...oldDoc}=JSON.parse(before),{paths:newPaths,...newDoc}=JSON.parse(after);
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  if(!same(oldDoc,newDoc)||newPaths.length!==oldPaths.length)throw new Error('文書全体に影響する変更です');
  for(let i=0;i<oldPaths.length;i++){
    const p=oldPaths[i],q=newPaths[i];
    if(p.id!==q.id||(!allowed.has(p.id)&&!same(p,q)))throw new Error('範囲外の図形にも影響します: '+p.id);
  }
}
async function exec(id,params,{record=true,openingFile=false}={}){
  const d=REG.get(id);if(!d){const near=[...REG.keys()].filter(k=>k.split('.')[0]===String(id).split('.')[0]).slice(0,6);throw new Error('命令「'+id+'」は無い'+(near.length?'。近い名前: '+near.join(', '):'。BK_CMD.list() で一覧'));}
  if(params!==undefined&&(params===null||typeof params!=='object'||Array.isArray(params)))throw new Error('params はオブジェクトで書く');
  params=params||{};
  let allowed=null;
  if(state.aiScope&&!d.readonly&&!openingFile){
    if(!scopedEdits.has(id))throw new Error('範囲を指定した文書で使えない命令です: '+id);
    allowed=new Set(editableIds(state.aiScope));
    const targets=params.target===undefined?[...allowed]:refs(params.target);
    if(!targets.length||targets.some(pid=>!allowed.has(pid)))throw new Error('対象が編集範囲外または保護されています');
    params={...params,target:targets};
  }else if(!state.aiScope&&scopedEdits.has(id)&&state.paths.some(p=>p.locked)){
    allowed=new Set(state.paths.filter(p=>!p.locked).map(p=>p.id));
    if(refs(params.target,{optional:true}).some(pid=>!allowed.has(pid)))throw new Error('ロック中の図形は変更できません');
  }
  const selection=state.selectedPaths.slice();
  const pre=snapshot(),stackCopy=undoStack.slice(),rstack=redoStack.slice(),origPush=pushUndo;
  liveEnd();let pushed=false;
  if(!d.readonly)pushUndo=function(){pushed=true;};
  let result;
  try{
    if(typeof stopReplay==='function'&&replaying)stopReplay();
    result=await d.run(params);
    if(!d.readonly){const post=snapshot();if(post===pre&&!d.allowNoChange)throw new Error('変わらなかった: '+(status()||'対象や値を確かめる'));
      if(allowed&&post!==pre)verifyScopedEdit(pre,post,allowed);
      if(post!==pre&&record)pushOnce(pre);}
  }catch(e){
    if(!d.readonly){try{restore(pre);setSelection(selection);}catch(_){}undoStack.length=0;undoStack.push(...stackCopy);redoStack.length=0;redoStack.push(...rstack);updateUndo();}
    throw e;
  }finally{pushUndo=origPush;}
  return result===undefined?{}:result;}
// `$名前` を params の中でも使えるように（batch で target 以外の欄に書いても通る）
const BK_CMD={
  version:'2026-12-30',
  validateEditPath,
  createHandoff(params){return BK_REVIEW.issue(editDocument(params));},
  acceptReview(){return BK_REVIEW.commit(pushOnce);},
  async newDocument(params){return{ok:true,...await exec('doc.new',params,{openingFile:true})};},
  async openEditFile(data){const r=await exec('doc.openJson',{json:data},{openingFile:true});setStatus('編集JSONを開きました（図形 '+r.count+'個）');return r;},
  list(filter){const q=filter?String(filter).toLowerCase():'';return[...REG.values()].filter(d=>!q||d.id.toLowerCase().includes(q)||d.summary.includes(q)||d.group===q).map(d=>({id:d.id,group:d.group,summary:d.summary,readonly:!!d.readonly}));},
  describe(id){const d=REG.get(id);if(!d)throw new Error('命令「'+id+'」は無い');return{id:d.id,group:d.group,summary:d.summary,readonly:!!d.readonly,params:d.params,example:d.example,returns:d.returns};},
  async run(id,params){ctx={results:[]};try{const r=await exec(id,params);return Object.assign({ok:true},r);}catch(e){return{ok:false,error:String(e.message||e)};}},
  async batch(cmds,opts){
    opts=opts||{};if(!Array.isArray(cmds)||!cmds.length)return{ok:false,error:'cmds は1つ以上の配列',results:[]};
    const pre=snapshot(),stackCopy=undoStack.slice(),rstack=redoStack.slice(),results=[];ctx={results};let failedAt;
    const selection=state.selectedPaths.slice();
    const undoAll=()=>{try{restore(pre);setSelection(selection);}catch(_){}undoStack.length=0;undoStack.push(...stackCopy);redoStack.length=0;redoStack.push(...rstack);updateUndo();};
    for(let i=0;i<cmds.length;i++){const c=cmds[i]||{};
      if(!c.id){results.push({id:undefined,ok:false,error:'cmds['+i+'] に id が無い'});failedAt=i;break;}
      try{const r=await exec(c.id,c.params,{record:false});const o={id:c.id,ok:true};if(r.ref!==undefined)o.ref=r.ref;if(r.refs)o.refs=r.refs;
        if(opts.verbose||r.ref===undefined)o.result=r;results.push(o);}
      catch(e){results.push({id:c.id,ok:false,error:String(e.message||e)});failedAt=i;break;}}
    if(failedAt!==undefined||opts.dryRun){undoAll();return Object.assign({ok:false,results},failedAt!==undefined?{failedAt}:{dryRun:true,ok:true},{rolledBack:true});}
    const post=snapshot();if(post!==pre)pushOnce(pre);
    return{ok:true,results};},
  guide(){return GUIDE;}
};
const GUIDE=[
'# BezierKit を AI から操作する（BK_CMD）',
'白いカードの文字は lint.contrast で確認。findings の fix は対象IDを指定した style.set。作業コピーで適用し session(propose) で比較用に返す。',
'範囲を受け取って編集したら bezierkit_session(action="propose",path="案.bk.review.json") で返す。人が元の原稿の「AIの修正案を確認」で開き、変更一覧と絵を確認して採用する。',
'既存の絵: 選択をAIに渡す／このレイヤーをAIに渡す で .bk.json を保存し、MCP session(open) で開く。selection.describe で範囲を読み、target を省けば許可範囲全体を編集する。ロックと範囲外への連動変更は拒否する。範囲のある文書で使える命令: '+[...scopedEdits].join(', ')+'。',
'文字を保った移動は move、文言変更は text.set、点・ハンドルは path.editNode、役割は role.set。session(save) の path を .bk.json にすると編集データを保存する。',
'1. BK_CMD.list() で命令を探す。BK_CMD.describe(id) で入力の形と例を見る。',
'2. 座標は px。アートボードの左上が原点、x 右・y 下。1px=1pt。色は #rrggbb（塗り・線なしは "none"）。',
'3. 図形には name を付ける。後の命令から "$名前" で指せる。batch では "$0"（0番目の結果の図形）も使える。target は配列も可。',
'4. まず doc.new で紙の大きさを決める。描く順は、背景（下）から前景（上）へ。重ね順は描いた順。',
'5. 組み立ては batch でまとめて送る。1つでも失敗したら全部巻き戻る。成功したら Undo 1回で batch の前に戻る。dryRun:true で試し打ち。',
'6. 描いたら必ず確かめる: doc.describe（図形の数・名前・外接枠）、doc.png（見た目）。成功した、だけで済ませない。',
'7. 形の作り方: shape.rect/ellipse/polygon/star/line、曲線は path.bezier（点とハンドル）か path.svgd（SVG の d）。雲のような形は円をいくつか重ねて pathfinder.union。',
'8. 色: style.set（塗り・線）、fill.gradient（グラデ）。回す・動かす・拡縮は transform。整列は align。',
'9. 落とし穴: transform は選んだ図形の中心が回転の中心（cx,cy で変えられる）。pathfinder は閉じた図形だけ。文字は transform でアウトライン化される。target を省くと「今選ばれている図形」になる。',
'10. 手本（青空に雲と太陽）: doc.new{w:800,h:500} → shape.rect{x:0,y:0,w:800,h:500,fill:"#8ecbff",stroke:"none"} → shape.ellipse（円を3つ重ねて name）→ pathfinder.union{name:"雲"} → fill.gradient → shape.ellipse{太陽} → text.add → doc.png。'
].join('\n');
window.BK_CMD=BK_CMD;
for(const [button,scope] of [['saveEditJson','document'],['saveSelectionJson','selection'],['saveLayerJson','layer']]){
  $(button).addEventListener('click',()=>{
    try{
      const filename=askFilename('bezier-drawing.bk.json','.bk.json');if(!filename)return;
      const data=scope==='document'?editDocument({scope}):BK_CMD.createHandoff({scope});
      downloadBlob(new Blob([JSON.stringify(data,null,2)+'\n'],{type:'application/json'}),filename);
      setStatus(filename+' を保存しました');
    }catch(error){setStatus(error.message);}
  });
}
window.__bkList=f=>BK_CMD.list(f);window.__bkDescribe=id=>BK_CMD.describe(id);window.__bkCmd=(id,p)=>BK_CMD.run(id,p);window.__bkBatch=(c,o)=>BK_CMD.batch(c,o);
window.__bkReg=reg; // 検査・拡張用
(async()=>{try{await ensureFont();}catch(_){}window.BK_CMD_READY=true;})();
})();
