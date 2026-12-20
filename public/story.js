import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const urls={
  bee:'https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/hf_20261017_132918_e8364d8f-7df2-4788-a725-dec28ec19af8.glb',
  wing:'https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/hf_20261017_132814_3a56ac14-47d8-4e49-a163-94234dea5639.png',
};
const desktop=[
  {x:-.03,y:-.62,s:.82,yaw:150,pitch:6,roll:-4},
  {x:-.30,y:-.04,s:1,yaw:125,pitch:10,roll:6},
  {x:.22,y:-.30,s:1,yaw:40,pitch:-6,roll:-8},
  {x:-.22,y:.02,s:.96,yaw:160,pitch:8,roll:4},
  {x:.20,y:-.78,s:.48,yaw:105,pitch:4,roll:0},
];
const mobile=[
  {x:.35,y:-.4,s:.62,yaw:150,pitch:6,roll:-4},
  {x:.10,y:.12,s:.8,yaw:125,pitch:10,roll:6},
  {x:.15,y:-.20,s:.75,yaw:40,pitch:-6,roll:-8},
  {x:.72,y:-.65,s:.42,yaw:160,pitch:8,roll:4},
  {x:0,y:-.30,s:.32,yaw:105,pitch:4,roll:0},
];
const canvas=document.getElementById('bee');
const reduceMotion=matchMedia('(prefers-reduced-motion: reduce)');
const clamp=(n,a=0,b=1)=>Math.min(b,Math.max(a,n));
const lerp=(a,b,t)=>a+(b-a)*t;
const radians=degrees=>degrees*Math.PI/180;
const lerpAngle=(a,b,t)=>{const d=((b-a+540)%360)-180;return a+d*t;};
const ease=t=>t<.5?4*t*t*t:1-Math.pow(-2*t+2,3)/2;
const storySections=[...document.querySelectorAll('main>section')];
const flowers=[...document.querySelectorAll('[data-speed]')];

const observer=new IntersectionObserver(entries=>{
  for(const entry of entries)if(entry.isIntersecting)entry.target.classList.add('in');
},{threshold:.3});
for(const section of storySections)observer.observe(section);

function updateStory(){
  const h=window.innerHeight;
  if(!reduceMotion.matches){
    for(const element of flowers){
      const section=element.closest('main>section');
      if(!section)continue;
      const progress=-section.getBoundingClientRect().top/h;
      const speed=Number(element.dataset.speed)||0;
      const rotation=Number(element.dataset.rot)||0;
      element.style.transform=`translate3d(0,${progress*speed*h}px,0) rotate(${progress*rotation}deg)`;
    }
  }
  const focusY=h*.06;
  const active=storySections.find(section=>{const box=section.getBoundingClientRect();return box.top<=focusY&&box.bottom>=focusY;});
  document.body.classList.toggle('on-dark',active?.dataset.theme==='dark');
}
let scrollPending=false;
function scheduleStory(){if(scrollPending)return;scrollPending=true;requestAnimationFrame(()=>{scrollPending=false;updateStory();});}
window.addEventListener('scroll',scheduleStory,{passive:true});
window.addEventListener('resize',scheduleStory,{passive:true});
updateStory();

function fallbackWingTexture(){
  const c=document.createElement('canvas');c.width=1024;c.height=576;
  const g=c.getContext('2d');
  const gradient=g.createLinearGradient(0,100,1000,490);
  gradient.addColorStop(0,'rgba(255,255,255,.78)');gradient.addColorStop(.48,'rgba(209,219,255,.62)');gradient.addColorStop(1,'rgba(235,205,255,.22)');
  g.fillStyle=gradient;g.beginPath();g.moveTo(0,288);g.bezierCurveTo(210,225,555,58,1000,24);g.bezierCurveTo(885,235,890,354,1000,552);g.bezierCurveTo(540,515,195,354,0,288);g.fill();
  g.strokeStyle='rgba(255,255,255,.64)';g.lineWidth=5;g.beginPath();
  for(let i=0;i<7;i++){g.moveTo(0,288);g.quadraticCurveTo(330,160+i*38,980,34+i*80);}
  g.stroke();
  const texture=new THREE.CanvasTexture(c);texture.colorSpace=THREE.SRGBColorSpace;texture.needsUpdate=true;return texture;
}
function createWingTexture(){
  return new Promise(resolve=>{
    const image=new Image();image.crossOrigin='anonymous';
    image.onload=()=>{
      try{
        const c=document.createElement('canvas');c.width=1024;c.height=576;
        const g=c.getContext('2d',{willReadFrequently:true});g.drawImage(image,0,0,1024,576);
        const data=g.getImageData(0,0,1024,576);const px=data.data;
        for(let i=0;i<px.length;i+=4){const l=(px[i]*.3+px[i+1]*.59+px[i+2]*.11)/255;px[i+3]=Math.round(clamp((l-.035)*4.2)*255);px[i]=Math.min(255,px[i]*1.5+30);px[i+1]=Math.min(255,px[i+1]*1.5+30);px[i+2]=Math.min(255,px[i+2]*1.5+40);}
        g.putImageData(data,0,0);const texture=new THREE.CanvasTexture(c);texture.colorSpace=THREE.SRGBColorSpace;texture.needsUpdate=true;resolve(texture);
      }catch{resolve(fallbackWingTexture());}
    };
    image.onerror=()=>resolve(fallbackWingTexture());image.src=urls.wing;
  });
}

async function startBee(){
  if(!canvas)return window.finishStoryLoading?.(false);
  let renderer;
  try{
    renderer=new THREE.WebGLRenderer({canvas,antialias:true,alpha:true});
    renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,2));
    renderer.outputColorSpace=THREE.SRGBColorSpace;
    renderer.toneMapping=THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure=1.15;
  }catch{window.finishStoryLoading?.(false);return;}

  const scene=new THREE.Scene();
  const camera=new THREE.PerspectiveCamera(30,window.innerWidth/window.innerHeight,.1,100);camera.position.set(0,0,10);
  const pmrem=new THREE.PMREMGenerator(renderer);
  scene.environment=pmrem.fromScene(new RoomEnvironment(),.04).texture;pmrem.dispose();
  scene.add(new THREE.HemisphereLight(0xf2eeff,0x7a62c9,1.3));
  const key=new THREE.DirectionalLight(0xfff1d6,2.6);key.position.set(3,5,6);scene.add(key);
  const fill=new THREE.DirectionalLight(0xc8b8ff,2.2);fill.position.set(-5,2,-4);scene.add(fill);

  const flight=new THREE.Group();scene.add(flight);
  const beeRoot=new THREE.Group();flight.add(beeRoot);
  const holder=new THREE.Group();beeRoot.add(holder);
  const wings=[];
  const resize=()=>{renderer.setSize(window.innerWidth,window.innerHeight,false);camera.aspect=window.innerWidth/window.innerHeight;camera.updateProjectionMatrix();};
  resize();window.addEventListener('resize',resize,{passive:true});
  const pointer={x:0,y:0,sx:0,sy:0};
  window.addEventListener('pointermove',event=>{
    if(reduceMotion.matches)return;
    pointer.x=(event.clientX/window.innerWidth)*2-1;
    pointer.y=1-(event.clientY/window.innerHeight)*2;
  },{passive:true});

  new GLTFLoader().load(urls.bee,async gltf=>{
    const model=gltf.scene;
    model.rotation.set(0,Math.PI/2,0);
    model.traverse(object=>{
      if(!object.isMesh)return;
      object.frustumCulled=false;
      for(const material of Array.isArray(object.material)?object.material:[object.material])if(material)material.envMapIntensity=.7;
    });
    holder.add(model);
    let bounds=new THREE.Box3().setFromObject(holder);const dimensions=bounds.getSize(new THREE.Vector3());
    const maximum=Math.max(dimensions.x,dimensions.y,dimensions.z)||1;
    model.scale.multiplyScalar(1/maximum);
    bounds=new THREE.Box3().setFromObject(holder);const center=bounds.getCenter(new THREE.Vector3());model.position.sub(center);
    bounds=new THREE.Box3().setFromObject(holder);
    const anchorX=bounds.min.x+(bounds.max.x-bounds.min.x)*.66;
    const anchorY=bounds.max.y*.86;
    const anchorZ=(bounds.max.z-bounds.min.z)*.05;
    const wingMap=await createWingTexture();
    const definitions=[{span:.72,sweep:-.42,phase:0,lift:.02},{span:.52,sweep:-.95,phase:-.5,lift:-.01}];
    for(const side of [1,-1]){
      const mount=new THREE.Group();mount.position.set(anchorX,anchorY,anchorZ);mount.scale.z=side;beeRoot.add(mount);
      for(const definition of definitions){
        const sweep=new THREE.Group();sweep.rotation.y=definition.sweep;sweep.position.y=definition.lift;mount.add(sweep);
        for(const [offset,opacity] of [[0,.95],[.55,.28],[-.55,.28]]){
          const flap=new THREE.Group();sweep.add(flap);
          const geometry=new THREE.PlaneGeometry(definition.span,definition.span*9/16);
          geometry.translate(definition.span/2-definition.span*.03,0,0);geometry.rotateX(-Math.PI/2);geometry.rotateY(-Math.PI/2);
          const material=new THREE.MeshBasicMaterial({map:wingMap,transparent:true,opacity,side:THREE.DoubleSide,depthWrite:false,color:0xffffff,blending:THREE.NormalBlending});
          flap.add(new THREE.Mesh(geometry,material));wings.push({group:flap,phase:definition.phase+offset});
        }
      }
    }
    runAnimation();window.finishStoryLoading?.(true);
  },undefined,()=>window.finishStoryLoading?.(false));

  const clock=new THREE.Clock();
  const current={x:0,y:0,s:1,yaw:150,pitch:6,roll:-4};
  function targetAt(position){
    const keys=window.innerWidth<760?mobile:desktop;
    const p=clamp(Number.isFinite(position)?position:0,0,keys.length-1);
    const index=Math.min(keys.length-2,Math.floor(p));const local=p-index;
    const t=ease(clamp((local-.12)/.76));const dive=Math.sin(t*Math.PI)*-.22;
    const a=keys[index],b=keys[index+1];
    return{x:lerp(a.x,b.x,t),y:lerp(a.y,b.y,t)+dive,s:lerp(a.s,b.s,t)*(1+Math.sin(t*Math.PI)*.12),yaw:lerpAngle(a.yaw,b.yaw,t),pitch:lerp(a.pitch,b.pitch,t),roll:lerp(a.roll,b.roll,t),moving:Math.sin(t*Math.PI)};
  }
  function runAnimation(){
    let frame=0;
    const animate=()=>{
      frame=requestAnimationFrame(animate);
      const dt=Math.min(clock.getDelta(),.05),elapsed=clock.elapsedTime;
      const target=targetAt(reduceMotion.matches?0:window.scrollY/window.innerHeight);
      const follow=1-Math.exp(-dt*3.2),turn=1-Math.exp(-dt*2.6),mouseFollow=1-Math.exp(-dt*2);
      pointer.sx=lerp(pointer.sx,pointer.x,mouseFollow);pointer.sy=lerp(pointer.sy,pointer.y,mouseFollow);
      const before={x:current.x,y:current.y};
      current.x=lerp(current.x,target.x,follow);current.y=lerp(current.y,target.y,follow);current.s=lerp(current.s,target.s,follow);
      current.yaw=lerpAngle(current.yaw,target.yaw,turn);current.pitch=lerp(current.pitch,target.pitch,follow);current.roll=lerp(current.roll,target.roll,follow);
      const vx=(current.x-before.x)/Math.max(dt,.001),vy=(current.y-before.y)/Math.max(dt,.001);
      const halfH=Math.tan(radians(camera.fov/2))*camera.position.z,halfW=halfH*camera.aspect;
      const hover=reduceMotion.matches?0:Math.sin(elapsed*2.1)*.045+Math.sin(elapsed*3.7)*.015;
      flight.position.set(current.x*halfW+(reduceMotion.matches?0:Math.sin(elapsed*1.3)*.04+pointer.sx*.12),current.y*halfH+hover*halfH*.5+(reduceMotion.matches?0:pointer.sy*.08),reduceMotion.matches?0:Math.sin(elapsed*.9)*.15);
      flight.scale.setScalar(halfH*2*.30*current.s);
      flight.rotation.y=-radians(current.yaw+(reduceMotion.matches?0:pointer.sx*12));
      beeRoot.rotation.order='YZX';
      beeRoot.rotation.set(radians(current.roll+(reduceMotion.matches?0:clamp(vx*18,-30,30)+Math.sin(elapsed*1.7)*4)),0,radians(current.pitch-clamp(vy*22,-28,28)+(reduceMotion.matches?0:Math.sin(elapsed*2.1+1)*3+pointer.sy*6)));
      if(!reduceMotion.matches){const frequency=2*Math.PI*(17+target.moving*5);for(const wing of wings){const beat=Math.sin(elapsed*frequency+wing.phase);wing.group.rotation.x=-.25+beat*.95;wing.group.rotation.y=beat*.18;}}
      renderer.render(scene,camera);
    };
    animate();
  }
}

startBee().catch(()=>window.finishStoryLoading?.(false));
