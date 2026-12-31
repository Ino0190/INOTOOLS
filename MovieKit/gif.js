'use strict';

function bk28Palette(rgba,n,skip){const cnt=new Uint32Array(32768),sr=new Float64Array(32768),sg=new Float64Array(32768),sb=new Float64Array(32768);
 for(let i=0;i<rgba.length;i+=4){if(skip&&rgba[i+3]<128)continue;const k=((rgba[i]>>3)<<10)|((rgba[i+1]>>3)<<5)|(rgba[i+2]>>3);cnt[k]++;sr[k]+=rgba[i];sg[k]+=rgba[i+1];sb[k]+=rgba[i+2];}
 const bins=[];for(let k=0;k<32768;k++)if(cnt[k])bins.push({n:cnt[k],r:sr[k]/cnt[k],g:sg[k]/cnt[k],b:sb[k]/cnt[k]});
 if(!bins.length)return[[0,0,0]];
 let boxes=[bins];
 const range=bx=>{let a=[255,255,255],z=[0,0,0];bx.forEach(c=>{[c.r,c.g,c.b].forEach((v,j)=>{if(v<a[j])a[j]=v;if(v>z[j])z[j]=v;});});const d=[z[0]-a[0],z[1]-a[1],z[2]-a[2]],m=Math.max(...d);return{d,m,axis:d.indexOf(m)};};
 while(boxes.length<n){let bi=-1,best=0;boxes.forEach((bx,i)=>{if(bx.length<2)return;const r=range(bx),score=r.m*Math.log2(2+bx.reduce((a,c)=>a+c.n,0));if(score>best){best=score;bi=i;}});
  if(bi<0)break;const bx=boxes[bi],ax=['r','g','b'][range(bx).axis];bx.sort((a,b)=>a[ax]-b[ax]);
  const tot=bx.reduce((a,c)=>a+c.n,0);let acc=0,cut=1;for(let i=0;i<bx.length-1;i++){acc+=bx[i].n;cut=i+1;if(acc>=tot/2)break;}
  boxes.splice(bi,1,bx.slice(0,cut),bx.slice(cut));}
 return boxes.map(bx=>{const t=bx.reduce((a,c)=>a+c.n,0);return[Math.round(bx.reduce((a,c)=>a+c.r*c.n,0)/t),Math.round(bx.reduce((a,c)=>a+c.g*c.n,0)/t),Math.round(bx.reduce((a,c)=>a+c.b*c.n,0)/t)];});}
function bk28Nearest(pal,r,g,b){let bi=0,bd=1e18;for(let i=0;i<pal.length;i++){const p=pal[i],d=(p[0]-r)*(p[0]-r)+(p[1]-g)*(p[1]-g)+(p[2]-b)*(p[2]-b);if(d<bd){bd=d;bi=i;if(!d)break;}}return bi;}
function bk28Lzw(idx,minBits){const clear=1<<minBits,eoi=clear+1;let size=minBits+1,next=eoi+1,dict=new Map(),cur=0,bits=0;const out=[];
 const emit=c=>{cur|=c<<bits;bits+=size;while(bits>=8){out.push(cur&255);cur>>>=8;bits-=8;}};
 emit(clear);let pre=idx[0];
 for(let i=1;i<idx.length;i++){const k=idx[i],key=pre*256+k,hit=dict.get(key);
  if(hit!==undefined){pre=hit;continue;}
  emit(pre);
  if(next===4096){emit(clear);dict=new Map();next=eoi+1;size=minBits+1;}
  else{if(next>=(1<<size))size++;dict.set(key,next++);}
  pre=k;}
 emit(pre);if(next>=(1<<size)&&size<12)size++;emit(eoi);if(bits>0)out.push(cur&255);
 return Uint8Array.from(out);}

// GIF89a with one RGB332 palette and full frames. The LZW encoder is shared with BezierKit.
function gifWriter(width,height,logoColors=null) {
  const u8=values=>Uint8Array.from(values);
  const word=n=>[n&255,n>>8];
  const ascii=s=>Array.from(s,c=>c.charCodeAt(0));
  const palette=[];
  const cache=logoColors?new Int16Array(32768).fill(-1):null;
  if(logoColors){
    palette.push(0,0,0,...logoColors.flat());
    while(palette.length<768)palette.push(0);
  }else for(let i=0;i<256;i++)palette.push(Math.round((i>>5)*255/7),Math.round(((i>>2)&7)*255/7),(i&3)*85);
  const parts=[u8([...ascii('GIF89a'),...word(width),...word(height),0xf7,0,0,...palette,
    0x21,0xff,11,...ascii('NETSCAPE2.0'),3,1,0,0,0])];
  return {
    add(rgba,delay) {
      const pixels=new Uint8Array(width*height);
      for(let i=0;i<pixels.length;i++){
        const p=i*4,r=rgba[p],g=rgba[p+1],b=rgba[p+2];
        if(!logoColors){pixels[i]=(r&224)|((g&224)>>3)|(b>>6);continue;}
        if(rgba[p+3]<128)continue;
        const key=((r>>3)<<10)|((g>>3)<<5)|(b>>3);
        if(cache[key]<0)cache[key]=1+bk28Nearest(logoColors,r,g,b);
        pixels[i]=cache[key];
      }
      const codes=bk28Lzw(pixels,8);
      parts.push(u8([0x21,0xf9,4,logoColors?9:4,...word(delay),0,0,0x2c,0,0,0,0,...word(width),...word(height),0,8]));
      for(let i=0;i<codes.length;i+=255){
        const block=codes.subarray(i,i+255);parts.push(u8([block.length]),block);
      }
      parts.push(u8([0]));
    },
    finish(){return new Blob([...parts,u8([0x3b])],{type:'image/gif'});}
  };
}
async function exportGif(start,end,suffix){
  stop();
  const previous=position,id=token;
  exporting=true;setPlace('');refresh();
  interruptExport=stop;
  $('progressTitle').textContent='GIFを書き出し中';
  $('bar').value=0;$('percent').value='0%';$('progress').showModal();
  const view=document.createElement('canvas');view.width=640;view.height=360;
  const g=view.getContext('2d',{willReadFrequently:true});
  try{
    const encoder=gifWriter(view.width,view.height);
    const ticks=Math.max(1,Math.round((end-start)*100));
    for(let n=0;n<ticks;n+=10){
      const t=start+n/100,i=clipAt(t),c=clips[i];
      if(id!==token || !await prepare(c,t-offset(i),id))break;
      draw(c,t-offset(i));g.drawImage(canvas,0,0,view.width,view.height);
      encoder.add(g.getImageData(0,0,view.width,view.height).data,Math.min(10,ticks-n));
      const ratio=Math.min(1,(n+10)/ticks);
      $('bar').value=ratio;$('percent').value=Math.floor(100*ratio)+'%';
      await new Promise(resolve=>setTimeout(resolve,0));
    }
    if(id===token){download(encoder.finish(),title()+suffix+'.gif');say('ループGIFを書き出しました');}
    else say('書き出しをキャンセルしました');
  }catch(error){say('GIFを書き出せませんでした。'+error.message);}
  finally{interruptExport=null;exporting=false;$('progress').close();await seek(previous);}
}
