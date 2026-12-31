'use strict';

let modelLibrary,modelRenderer;
function loadModelLibrary(){
  if(!modelLibrary)modelLibrary=new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src='vendor/three-gltf-0.160.0.js';
    script.onload=()=>resolve(window.MovieKitGLTF);
    script.onerror=()=>{script.remove();modelLibrary=null;reject(Error('3Dライブラリを読み込めませんでした'));};
    document.head.append(script);
  });
  return modelLibrary;
}
async function inspectModel(file,key){
  const T=await loadModelLibrary(),buffer=await file.arrayBuffer();
  const manager=new T.LoadingManager();
  // CadKit GLBs embed their assets. External textures or buffers are not part of this file.
  manager.setURLModifier(url=>{
    if(/^(blob:|data:)/i.test(url))return url;
    throw Error('画像・バッファを埋め込んだGLBを選んでください');
  });
  const gltf=await new T.GLTFLoader(manager).parseAsync(buffer,'');
  const root=gltf.scene,scene=new T.Scene(),camera=new T.OrthographicCamera();
  scene.add(root);
  scene.add(new T.HemisphereLight(0xffffff,0xb4bbcb,1.8));
  const light=new T.DirectionalLight(0xffffff,2.4);light.position.set(3,5,4);scene.add(light);
  const animation=gltf.animations.find(a=>a.duration>.001);
  const mixer=new T.AnimationMixer(root);
  if(animation)mixer.clipAction(animation).play();
  const seconds=animation?animation.duration:4;
  const bounds=new T.Box3();
  for(let i=0;i<(animation?9:1);i++){
    mixer.setTime(seconds*i/9);
    root.updateMatrixWorld(true);bounds.expandByObject(root);
  }
  if(bounds.isEmpty())throw Error('表示できる形状がGLBにありません');
  const center=bounds.getCenter(new T.Vector3()),radius=bounds.getSize(new T.Vector3()).length()*.5||1;
  camera.left=camera.bottom=-radius*1.08;camera.right=camera.top=radius*1.08;
  camera.near=radius*.01;camera.far=radius*12;camera.updateProjectionMatrix();
  if(!modelRenderer){
    try{modelRenderer=new T.WebGLRenderer({alpha:true,antialias:true,preserveDrawingBuffer:true});}
    catch{throw Error('3D表示にはWebGLが必要です。ブラウザのグラフィック設定を確認してください');}
    modelRenderer.setClearColor(0,0);modelRenderer.setSize(800,800,false);
  }
  const cache=new Map();
  const project=gltf.parser.json.scenes?.[gltf.parser.json.scene||0]?.extras?.cadkitProject ||
    gltf.parser.json.nodes?.find(n=>n.extras?.cadkitProject)?.extras.cadkitProject;
  const source={key,name:file.name,originals:[file],seconds,model:true,maker:project?'CadKit':null,project,
    async frame(t,view={}){
      const frame=Math.min(Math.max(0,Math.floor(t*30+1e-7)),Math.max(0,Math.ceil(seconds*30)-1));
      const mode=view.mode||'auto',yaw=view.yaw||0,id=[frame,mode,yaw].join('/');
      if(cache.has(id))return cache.get(id);
      const time=frame/30;
      mixer.setTime(time);
      const orbit=mode==='orbit'||(mode==='auto'&&!animation);
      const angle=(35+yaw)*Math.PI/180+(orbit?2*Math.PI*time/seconds:0);
      camera.position.set(Math.sin(angle)*3.6,.95,Math.cos(angle)*3.6).multiplyScalar(radius).add(center);
      camera.lookAt(center);modelRenderer.render(scene,camera);
      // Snapshot before a second source or a logo reuses the same WebGL renderer.
      const c=document.createElement('canvas');c.width=c.height=800;
      c.getContext('2d').drawImage(modelRenderer.domElement,0,0);
      if(cache.size>=3)cache.delete(cache.keys().next().value);
      cache.set(id,c);return c;
    }};
  source.thumb=thumbOf(await source.frame(0));return source;
}
