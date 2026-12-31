// PhysicsLab は +X 前・m。車体は +Z 前。座面、ペダル、ハンドルの寸法は2.5tモデルに合わせる。
window.ForkliftDriver = (() => {
  const libraries = new WeakMap();
  const bodyVersion = 7;
  function create(T,version=bodyVersion,hinges=[],seatOffset=0) {
    if (!libraries.has(T)) libraries.set(T, window.createPLPersonLibrary(T));
    const jacket = new T.MeshStandardMaterial({color:0x3d7f4f,roughness:.8});
    const person = libraries.get(T).create({body:jacket,bodyVersion:version});
    const root = person.g, V = T.Vector3;
    root.rotation.y = -Math.PI/2;
    const scale=root.children[0].scale.x;
    // The clothed pelvis extends below the hip joint. Place its underside on the cushion.
    root.position.set(0,1.14+seatOffset-.80*scale,version>=6?-.211:-.245);
    root.updateMatrixWorld(true);
    const truckToPerson = root.matrixWorld.clone().invert();
    const soles=[1,-1].map((side,i)=>{
      const hinge=hinges[i]||new V(side*.125,.635,.265);
      return hinge.clone().add(new V(0,0,version>=6?-.030:-.049));
    });
    const feet=soles.map(v=>v.clone()), ankleOffset=new V(), pedalAxis=new V(1,0,0);
    const wrists = [new V(),new V()], grips = [new T.Quaternion(),new T.Quaternion()];
    const face = person.head.getObjectByName('顔と髪');
    const eye = new V(), up = new V(0,1,0), fingers=new V(), x=new V(), y=new V(), z=new V();
    const basis=new T.Matrix4(), toLocal=root.quaternion.clone().invert();
    // 通常は伸ばしたPhysicsLabの手。ハンドルを握る姿勢だけ、指先をリムの下へ巻く。
    for(const arm of person.arms){
      const palm=arm.hand.children[0], g=palm.geometry.clone(), pos=g.attributes.position, normal=g.attributes.normal;
      for(let i=0;i<pos.count;i++){
        const h=pos.getY(i);
        if(h>=-.073)continue;
        const a=Math.min(1.95,(-.073-h)/.048), c=Math.cos(a), s=Math.sin(a), r=.048+pos.getZ(i);
        pos.setY(i,-.073-r*s);pos.setZ(i,r*c-.048);
        const ny=normal.getY(i),nz=normal.getZ(i);normal.setY(i,ny*c-nz*s);normal.setZ(i,ny*s+nz*c);
      }
      g.computeBoundingBox();g.computeBoundingSphere();palm.geometry=g;
    }
    let lastAngle,lastLook,lastLeft,lastRight,lastRightYaw;
    const previousGrip=new V(Infinity,Infinity,Infinity);
    function pose(angle=0,look=0,leftPitch=0,rightPitch=0,rightGrip=null,rightYaw=angle) {
      const pedalsChanged=leftPitch!==lastLeft || rightPitch!==lastRight;
      const handChanged=rightYaw!==lastRightYaw || (rightGrip?!rightGrip.equals(previousGrip):Number.isFinite(previousGrip.x));
      if(angle===lastAngle && look===lastLook && !pedalsChanged && !handChanged)return;
      if(angle!==lastAngle || handChanged){
        wrists.forEach((w,i)=>{
          const side=i ? -1 : 1;
          const yaw=i?rightYaw:angle;
          fingers.set(-side*.17,-.19,1).normalize().applyAxisAngle(up,yaw);
          w.set(side*.139,0,-.058).applyAxisAngle(up,angle);
          w.y=1.393;w.z+=.272;
          if(i&&rightGrip)w.copy(rightGrip);
          w.addScaledVector(fingers,-.07*scale).applyMatrix4(truckToPerson);
          y.copy(fingers).negate();x.set(-side,0,0).applyAxisAngle(up,yaw);
          x.addScaledVector(y,-x.dot(y)).normalize();z.crossVectors(x,y);
          grips[i].setFromRotationMatrix(basis.makeBasis(x,y,z)).premultiply(toLocal);
        });
      }
      if(angle!==lastAngle || pedalsChanged || handChanged){
        feet.forEach((target,i)=>{
          const pitch=i?rightPitch:leftPitch;
          target.copy(soles[i]);target.y+=.06*scale;
          if(hinges[i])target.sub(hinges[i]).applyAxisAngle(pedalAxis,pitch).add(hinges[i]);
          target.applyMatrix4(truckToPerson);
        });
        person.pose({hands:wrists,wristTargets:true,feet,snap:true});
        person.arms.forEach((a,i)=>a.hand.quaternion.copy(person.up.quaternion).invert().multiply(grips[i]));
        person.legs.forEach((leg,i)=>{
          const pitch=i?rightPitch:leftPitch;
          leg.foot.rotation.z=-pitch;
          ankleOffset.set(0,-.06,0).applyQuaternion(leg.foot.quaternion);
          leg.foot.position.copy(leg.end).add(ankleOffset);
        });
      }
      lastAngle=angle;lastLook=look;lastLeft=leftPitch;lastRight=rightPitch;lastRightYaw=rightYaw;
      if(rightGrip)previousGrip.copy(rightGrip);else previousGrip.setScalar(Infinity);
      person.head.rotation.order='ZYX';
      person.head.rotation.z=person.lean*.9;
      person.head.rotation.y=look;
      // 視点は車体座標。車が移動・旋回しても同じ人物の目から外を見る。
      root.updateWorldMatrix(true,true);
      eye.set(.091,-.003,0).applyMatrix4(face.matrixWorld);
      if(root.parent)root.parent.worldToLocal(eye);
    }
    pose();
    return {person,root,eye,pose};
  }
  return {create,bodyVersion};
})();
