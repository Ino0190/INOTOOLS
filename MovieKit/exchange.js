'use strict';

// Each editor window gets a private channel. Transfer only Files explicitly sent by a Kit.
window.KitMedia=(()=>{
  const kits=new Set(['MovieKit','BezierKit','SketchKit','CadKit','CaptureKit']);
  const local=location.protocol==='file:';
  const origin=local?'*':location.origin;
  const newId=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
  let role,receive,moviePeer;
  function peer(port,win,onFile){
    const pending=new Map();
    port.onmessage=async({data})=>{
      if(!data)return;
      if(data.kind==='received'){
        const result=pending.get(data.id);if(!result)return;
        clearTimeout(result.timer);pending.delete(data.id);
        if(data.error)result.reject(Error(data.error));else result.resolve();
      }else if(data.kind==='file' && data.file instanceof File){
        let error='';
        try{await onFile(data.file);}catch(e){error=e.message||'素材を開けませんでした';}
        port.postMessage({kind:'received',id:data.id,error});
      }
    };
    return {win,send(file){
      if(win.closed)return Promise.reject(Error('受け取り先のタブが閉じられています'));
      const id=newId();
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{pending.delete(id);reject(Error('受け取り先のタブを確認してください'));},120000);
        pending.set(id,{resolve,reject,timer});port.postMessage({kind:'file',id,file});
      });
    }};
  }
  function connect(target,onReturn){
    if(!kits.has(target))throw Error('連携先を開けません');
    const id=newId();
    const url=new URL('../'+target+(target==='CaptureKit'?'/assets.html':'/index.html'),location.href);
    url.hash=new URLSearchParams({kitMedia:id,from:role}).toString();
    const win=window.open(url.href,'_blank');
    if(!win)throw Error('ポップアップを許可してもう一度開いてください');
    return new Promise((resolve,reject)=>{
      function ready(e){
        if(e.source!==win||(local?!['null','file://'].includes(e.origin):e.origin!==origin)||e.data?.kitMedia!==id||e.data.role!==target||e.ports.length!==1)return;
        clearTimeout(timer);window.removeEventListener('message',ready);
        resolve(peer(e.ports[0],win,onReturn));
      }
      const timer=setTimeout(()=>{window.removeEventListener('message',ready);reject(Error(target+'の読み込みを確認してください'));},90000);
      window.addEventListener('message',ready);
    });
  }
  return {
    register(name,handler){
      role=name;receive=handler;
      const args=new URLSearchParams(location.hash.slice(1)),id=args.get('kitMedia'),from=args.get('from');
      if(!opener||!kits.has(from)||!id||!/^[\da-f-]{32}$/i.test(id))return;
      const pair=new MessageChannel(),p=peer(pair.port1,opener,handler);
      if(from==='MovieKit')moviePeer=p;
      opener.postMessage({kitMedia:id,role},origin,[pair.port2]);
      return from==='MovieKit';
    },
    async openEditor(target,original,onReturn){
      const p=await connect(target,onReturn);
      if(original)await p.send(original);
    },
    async send(makeFile){
      const linked=moviePeer&&!moviePeer.win.closed;
      // Open the receiving tab during the click, before serializing a large drawing or model.
      const connection=linked?Promise.resolve(moviePeer):connect('MovieKit',receive);
      const [p,file]=await Promise.all([connection,Promise.resolve().then(makeFile)]);
      moviePeer=p;await p.send(file);p.win.focus();
    }
  };
})();
