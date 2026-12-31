// Centerline trace of a cropped orthographic drawing. Work in raster coordinates
// until the final mapping into the existing underlay frame.
function traceDrawingCenterlines(data,w,h,frame,tolerance,minLength,threshold){
 const split=inkPaperSplit(data,w,h,threshold,.995);
 if(!split)return [];
 const stride=w+2,size=stride*(h+2),ink=new Uint8Array(size);
 const offsets=[-stride,1-stride,1,1+stride,stride,stride-1,-1,-stride-1];
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  if(split.label[y*w+x]===0)ink[(y+1)*stride+x+1]=1;
 }
 const pending=[new Set(),new Set()];
 for(let i=stride;i<size-stride;i++){
  if(ink[i]&&!(ink[i-1]&&ink[i+1]&&ink[i-stride]&&ink[i+stride])){
   pending[0].add(i);pending[1].add(i);
  }
 }
 // Zhang–Suen thinning. Each subiteration deletes simultaneously. Only
 // neighbors of a deleted pixel can change their eligibility in later passes.
 while(pending[0].size||pending[1].size){
  for(let phase=0;phase<2;phase++){
   const remove=[];
   for(const i of pending[phase]){
    if(!ink[i])continue;
    const n=ink[i-stride],e=ink[i+1],s=ink[i+stride],west=ink[i-1];
    if(phase===0?(n&&e&&s||e&&s&&west):(n&&e&&west||n&&s&&west))continue;
    let count=0,runs=0,prev=ink[i+offsets[7]];
    for(const d of offsets){
     const v=ink[i+d];count+=v;if(v&&!prev)runs++;prev=v;
    }
    if(count>=2&&count<=6&&runs===1)remove.push(i);
   }
   pending[phase].clear();
   for(const i of remove)ink[i]=0;
   for(const i of remove)for(const d of offsets){
    const j=i+d;if(ink[j]){pending[0].add(j);pending[1].add(j);}
   }
  }
 }
 const edges=new Uint8Array(size),degree=new Uint8Array(size);
 for(let i=stride;i<size-stride;i++)if(ink[i]){
  for(let d=0;d<8;d++){
   if(!ink[i+offsets[d]])continue;
   // At a right-angle bend the diagonal is a shortcut, not a third branch.
   if((d%2)&& (ink[i+offsets[d-1]]||ink[i+offsets[(d+1)%8]]))continue;
   edges[i]|=1<<d;degree[i]++;
  }
 }
 const xy=i=>({x:frame.x+(i%stride-.5)*frame.w/w,y:frame.y+(Math.floor(i/stride)-.5)*frame.h/h});
 const anchorOf=new Int32Array(size).fill(-1),anchors=[];
 for(let i=stride;i<size-stride;i++){
  if(degree[i]<1||degree[i]===2||anchorOf[i]>=0)continue;
  const id=anchors.length,group=[i];anchorOf[i]=id;
  let x=0,y=0;
  for(let k=0;k<group.length;k++){
   const j=group[k],p=xy(j);x+=p.x;y+=p.y;
   if(degree[j]<3)continue;
   for(let d=0;d<8;d++)if(edges[j]&(1<<d)){
    const n=j+offsets[d];
    if(degree[n]>=3&&anchorOf[n]<0){anchorOf[n]=id;group.push(n);}
   }
  }
  anchors.push({x:x/group.length,y:y/group.length});
 }
 const seen=new Uint8Array(size),paths=[];
 function follow(start,d){
  let i=start,closed=false;
  const a=anchorOf[start],pts=[a<0?xy(start):anchors[a]];
  while(true){
   seen[i]|=1<<d;i+=offsets[d];seen[i]|=1<<((d+4)%8);
   if(i===start||(a>=0&&anchorOf[i]===a)){closed=true;break;}
   pts.push(anchorOf[i]<0?xy(i):anchors[anchorOf[i]]);
   if(anchorOf[i]>=0)break;
   const next=edges[i]&~seen[i];if(!next)break;
   d=31-Math.clz32(next);
  }
  if(pts.length<(closed?3:2))return;
  let length=0;
  for(let k=1;k<pts.length;k++)length+=Math.hypot(pts[k].x-pts[k-1].x,pts[k].y-pts[k-1].y);
  if(closed)length+=Math.hypot(pts[0].x-pts.at(-1).x,pts[0].y-pts.at(-1).y);
  if(length<minLength&&!(degree[start]>=3&&degree[i]>=3))return;
  const nodes=closed?simplifyLoop(pts.map(p=>[p.x,p.y]),tolerance).map(([x,y])=>node(x,y)):
      rdp(pts,tolerance).map(p=>node(p.x,p.y));
  if(nodes.length>=(closed?3:2))paths.push({closed,nodes});
 }
 // Walk from endpoints and junctions first, then handle free-standing loops.
 for(const anchored of [true,false]){
  for(let i=stride;i<size-stride;i++)if(degree[i]&&((anchorOf[i]>=0)===anchored)){
   for(let d=0;d<8;d++)if((edges[i]&~seen[i])&(1<<d)){
    if(anchored&&anchorOf[i]===anchorOf[i+offsets[d]])continue;
    follow(i,d);
   }
  }
 }
 return paths;
}

// File handoff to CadKit. Coordinates stay in source image pixels until CadKit
// applies the requested width or height. The caller's document is untouched.
function traceDrawingSvg(img,{resolution=720,threshold=50,tolerance=.75,minLength=2}={}){
 const {data,w,h}=sampleTraceImage(img,resolution);
 const frame={x:0,y:0,w:img.naturalWidth,h:img.naturalHeight};
 const paths=traceDrawingCenterlines(data,w,h,frame,tolerance,minLength,threshold);
 if(!paths.length)throw new Error('図面の線を検出できませんでした');
 const svg=el('svg',{xmlns:NS,viewBox:'0 0 '+frame.w+' '+frame.h,fill:'none',stroke:'#20242c'});
 for(const path of paths)svg.appendChild(el('path',{d:singlePathData(path)}));
 return new XMLSerializer().serializeToString(svg);
}
