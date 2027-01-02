// 大厅只保留一个 Live2D 实例，控制台刷新不重复创建纹理。
(() => {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const body = document.body;
  const canvas = document.querySelector('#lobbyStage');
  let app, pet, loading, requested, activeURL;
  let tx=0, ty=0, idleTimer;
  function followScreen(){
    if(!app || reduced.matches) return;
    if(app.ticker.maxFPS) app.ticker.maxFPS=0;
    clearTimeout(idleTimer);
    idleTimer=setTimeout(()=>{app.ticker.maxFPS=30;},1200);
  }
  function animate(target,options) {
    if (!window.anime || reduced.matches || document.hidden) return;
    anime.animate(target,{ease:'out(4)',duration:520,...options});
  }
  function layout() {
    if (!pet) return;
    const w = canvas.parentElement.clientWidth, h = canvas.parentElement.clientHeight;
    if (!w || !h) return;
    // 画布上下留出视差余量，整幅角色可由合成器按屏幕刷新率平移。
    app.renderer.resize(w,h+40);
    pet.scale.set(1);
    const mw=pet.width||1, mh=pet.height||1;
    const scale=Math.min(h*1.53/mh,w*1.6/mw);
    pet.scale.set(scale);
    pet.x=(w-mw*scale)/2;
    pet.y=h*.114-(mh*scale*.10);
  }
  function visibility() {
    if(!app) return;
    if(!pet || document.hidden || !body.classList.contains('at-home') || document.querySelector('dialog[open]')){
      app.stop();

    } else {
      layout();

      app.start();
    }
  }
  async function load(url) {
    requested=url;
    if (!canvas || loading) return;
    if (pet && url===activeURL) return;
    if (pet) {
      app.stage.removeChild(pet);
      pet.destroy({children:true,texture:true,baseTexture:true});
      pet=null;
      activeURL=null;
      app.stop();
      canvas.parentElement.classList.remove('ready');
    }
    if (!url) return;
    loading=true;
    try {
      if (!app) {
        app=new PIXI.Application({view:canvas,backgroundAlpha:0,autoDensity:true,resolution:Math.min(2,devicePixelRatio),powerPreference:'low-power',premultipliedAlpha:false});
        app.ticker.maxFPS=30;
        app.ticker.add(()=>pet?.update(Math.min(66,app.ticker.deltaMS)));
      }
      const next=await PIXI.live2d.Live2DModel.from(url,{autoUpdate:false,autoInteract:false});
      if (requested!==url) {next.destroy({children:true,texture:true,baseTexture:true});return;}
      pet=next;
      const internal = pet.internalModel;
      const core = internal.coreModel;
      const model = core?._model;
      const renderer = [internal.renderer,internal._renderer,core?.renderer,core?._renderer,model?.renderer,model?._renderer,model?.getRenderer?.()]
        .find(r=>typeof r?.useHighPrecisionMask==='function');
      renderer?.useHighPrecisionMask(true);
      internal.once('beforeModelUpdate',()=>{
        for (const key of ['ParamEyeLOpen','ParamEyeROpen','ParamMouthOpenY','ParamMouthForm','ParamCheek']) {
          const index = core.getParameterIndex(key);
          if (index>=0) core.setParameterValueByIndex(index,key.includes('Eye')?1:0);
        }
      });
      let x=0, y=0;
      if (core?.setParameterValueById) internal.on('beforeModelUpdate',()=>{
        if (reduced.matches) return;
        const ease=1-Math.exp(-Math.min(app.ticker.deltaMS,64)/132);
        x+=(tx-x)*ease;
        y+=(ty-y)*ease;
        core.setParameterValueById('ParamAngleX',x*22);
        core.setParameterValueById('ParamAngleY',-y*18);
        core.setParameterValueById('ParamEyeBallX',-x*.74);
        core.setParameterValueById('ParamEyeBallY',-y*.72);
      });
      app.stage.addChild(pet);
      activeURL=url;
      visibility();
      canvas.parentElement.classList.add('ready');
      animate(canvas,{opacity:[0,1],translateY:[20,0],duration:650});
    } catch (e) {
      canvas.parentElement.classList.remove('ready');
      app?.stop();
      console.warn('大厅模型预览不可用',e.message);
    } finally { loading=false; if(requested!==url) load(requested); }
  }
  if(canvas){
    addEventListener('resize',layout);
    document.addEventListener('visibilitychange',visibility);
    document.addEventListener('pointermove',e=>{
      if (!pet || !body.classList.contains('at-home') || reduced.matches) return;
      followScreen();
      const box=canvas.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const clamp=v=>Math.max(-1,Math.min(1,v));
      tx=clamp((e.clientX-box.left-app.stage.x)/box.width*2-1);
      ty=clamp(((e.clientY-box.top-app.stage.y)/box.height-.29)*2);
    });
    document.addEventListener('pointerleave',()=>{tx=ty=0;followScreen();});
    const dock=document.querySelector('#ffDock');
    dock.addEventListener('toggle',()=>{if(dock.matches(':popover-open')) animate(dock,{translateY:[-8,0],opacity:[0,1],duration:240});});
    document.addEventListener('click',e=>{
      if(e.target.closest('[data-tab]') && dock.matches(':popover-open')) dock.hidePopover();
    });
    let last;
    window.shorePage=(tab,active)=>{
      const home=tab==='home';
      body.classList.toggle('at-home',home);
      document.querySelectorAll('.topLinks [data-tab]').forEach(b=>b.classList.toggle('chosen',b.dataset.tab===tab));
      if(home) load(active?.url);
      if(last!==tab){
        visibility();
        if(home) animate('#ffMain',{translateY:[18,0],opacity:[0,1]});
        else animate('#ffMain',{translateY:[8,0],duration:260});
        last=tab;
      }
    };
  }
  addEventListener('DOMContentLoaded',()=>{
    const dialog=document.querySelector('.character');
    if(dialog) new MutationObserver(()=>{
      visibility();
      if(dialog.open) animate(dialog,{translateY:[22,0],scale:[.97,1],opacity:[0,1],duration:360});
    }).observe(dialog,{attributes:true,attributeFilter:['open']});
    if(body.classList.contains('scene')) animate('#ui header, #ui footer',{translateY:[10,0],opacity:[0,1]});
    if(body.classList.contains('qq')) animate('.wrap',{translateY:[12,0],opacity:[0,1]});
  });
  document.addEventListener('pointerover',e=>{
    const b=e.target.closest('.route,.actions button,.topLinks button');
    if (!body.classList.contains('bay-on') && b && !b.contains(e.relatedTarget)) animate(b,{translateY:[0,-4,0],duration:390});
  });

  // 海湾、Live2D 舞台和操作层共用同一条相机轨迹。
  const lobby = body.classList.contains('console');
  if (!lobby && !body.classList.contains('scene')) return;
  const key = 'fatfish.bayTilt';
  let enabled = true;
  try { enabled = localStorage.getItem(key) !== 'off'; } catch {}
  const viewport = document.createElement('div');
  viewport.className = 'bay-viewport';
  viewport.setAttribute('aria-hidden','true');
  // 以原画坐标注册景片。相机在固定焦距下平移，所有景片朝向保持不变。
  const camera = document.createElement('div');
  camera.className = 'bay-camera';
  viewport.append(camera);
  body.prepend(viewport);
  const world = document.createElement('div');
  world.className='bay-world';
  camera.append(world);
  const planes=[];
  function sizeWorld(){
    // 最前面的景片横向最多移动 40 个原画像素，纵向最多 24 像素。
    const scale=Math.max(innerWidth/1450,innerHeight/970);
    camera.style.transform='translate(-50%,-50%) scale('+scale+')';
  }
  addEventListener('resize',sizeWorld);
  sizeWorld();

  // Canvas 只负责加载时绘制纹理。按区域裁去透明部分，运动期间只移动相机。
  function plane(name,travel,image,rect,path,coverage) {
    const [l,t,w,h]=rect;
    const node=document.createElement('canvas');
    node.dataset.layer=name;
    node.width=w; node.height=h;
    const ctx=node.getContext('2d',{willReadFrequently:!!coverage});
    ctx.translate(-l,-t);
    if(path) ctx.clip(new Path2D(path));
    ctx.drawImage(image,0,0,1536,1024);
    if(coverage){
      const pixels=ctx.getImageData(0,0,w,h);
      const p=pixels.data;
      for(let i=0;i<p.length;i+=4){
        if(!p[i+3]) continue;
        const j=i/4;
        const a=coverage(l+j%w,t+Math.floor(j/w),p[i],p[i+1],p[i+2]);
        p[i+3]*=Math.max(0,Math.min(1,a));
      }
      ctx.putImageData(pixels,0,0);
    }
    // 平行景片的透视投影可直接换算成位移，按绘制顺序合成，避免深度排序错层。
    node.style.left=l+'px';
    node.style.top=t+'px';
    planes.push({node,travel});
    world.append(node);
  }
  async function buildScene(){
    const [original,bay,sea,stone]=await Promise.all(
      ['summer-bay','bay-clear','bay-ocean','bay-stone'].map(async name=>{
        const img=new Image();
        img.src='./'+name+'.png';
        await img.decode();
        return img;
      })
    );
    // 遮挡处使用补绘的海天、海湾和无花木的石廊。保留原图的云、帆船、风铃和花叶。
    plane('sky',0,sea,[0,0,1536,1024]);
    plane('clouds',1,original,[280,0,1256,534],null,(u,v)=>
      Math.min((u-410)/100,(534-v)/38, Math.max((u-755)/64,(v-155)/40), Math.max((1120-u)/80,(381-v)/32)));
    plane('mountains',3,bay,[0,506,1190,128],null,(u,v)=>
      Math.min((v-506)/28,(634-v)/16,(1150-u)/105, Math.max((1005-u)/100,(586-v)/38)));
    plane('water',7,sea,[0,610,1536,414],null,(u,v)=>(v-611)/16);
    plane('sails',9,original,[213,609,814,162],null,(u,v)=>
      Math.min((v-610)/10,(771-v)/40,(u-213)/57,(969-u)/16));
    // 让整片近岸海水从小镇一直铺到画面底部，接缝落在空旷水域。
    // 右侧不再沿礁石裁多边形，给帆船和灯塔各留出完整的轮廓。
    const blend=n=>{const t=Math.min(1,Math.max(0,n));return t*t*(3-2*t);};
    plane('town',12,bay,[788,272,748,752],null,(u,v)=>{
      const deep=blend((v-650)/84);
      const coast=blend((u-941+deep*121)/(57+deep*67));
      const sky=blend((v-282)/96)*blend((v-480+blend((u-1080)/155)*198)/99);
      return coast*sky;
    });

    // 石柱与栏杆之间留有透明洞，海水能从每个立柱间隙连续通过。
    plane('terrace',23,stone,[0,0,1536,1024],
      'M0 0H312Q260 176 244 325Q240 392 275 454Q267 480 248 484Q247 504 206 522Q190 618 162 664L143 656V718L155 732L150 744L170 753V771L184 775Q842 760 1536 895V1024H0Z',
      (u,v,r,g,b)=>{
        if(u<202 || v<811) return 1;
        // 石材为暖色，穿过栏杆的海光为高饱和青色。
        return 1-(Math.min(g-r,b-r)-10)/24;
      });
    plane('column-vines',25,original,[0,0,220,804],
      'M0 0H184L100 117L90 223L46 266L78 360L46 470L69 622L48 690L107 764L0 773Z',
      (u,v,r,g,b)=>Math.min((g-b+4)/12,(g-r+17)/18));
    plane('canopy',31,original,[108,0,656,159],
      'M108 0H764V159H363L315 80L296 78L260 113L198 80Z',
      (u,v,r,g,b)=>Math.min((Math.max(r,g)-b+2)/18,(g-r+48)/22));
    plane('chime',38,original,[252,0,153,415],
      'M298 0L307 0L305 95L312 112L307 120L306 123C343 125 363 178 335 195L311 201L307 212L314 222L310 233Q343 305 400 369L381 359L346 327Q369 377 368 411L350 395L349 372L324 364Q305 335 307 287L299 244L302 231L298 215L301 199Q256 200 256 162Q261 123 300 123Z');
    plane('hydrangeas',40,original,[0,698,338,326],
      'M0 698L54 718L85 784L148 780L151 708L338 709L330 797L250 847L277 892L257 944L262 977L301 1024H0Z',
      (u,v,r,g,b)=>{
        const leaf=Math.min((g-b-5)/12,(g-r+31)/20);
        const flower=Math.min((b-r-7)/16,(b-g-5)/9);
        if(u<73&&v>778 || u<182&&v>926 || u>100&&u<229&&v>869&&v<918) return 1;
        return v<817 ? leaf : Math.max(leaf,flower);
      });
    plane('right-vines',36,original,[1290,770,246,126],
      'M1290 846L1330 810L1427 817L1473 770L1536 790V896Z',
      (u,v,r,g,b)=>Math.min((g-b-10)/18,(g-r+31)/26, (v-770)/27,(896-v)/20,
        (846+(u-1290)*.20-v)/15));
    paint();
    viewport.classList.add('ready');
  }
  let loaded=false, failed=false;
  function prepare(){
    if(loaded) return;
    loaded=true;
    buildScene().catch(e=>{
      failed=true;
      active=false; holding=pressed=false; aim(0,0);
      world.replaceChildren();
      button.disabled=true;
      button.title='分层素材加载失败，已使用原画';
      button.setAttribute('aria-pressed','false');
      console.warn('海湾景深',e.message);
    });
  }
  const button = document.createElement('button');
  button.className = 'bay-toggle hbtn';
  button.setAttribute('aria-label','海景分层视差');
  button.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 2 22 7.5V17L12 22 2 17V7.5ZM2 7.5 12 13 22 7.5M12 13V22"/></svg>3D';
  if (lobby) document.querySelector('.ff-clock').before(button);
  else document.querySelector('#setBtn').before(button);
  const bg = document.getElementById('bg');
  let x=0,y=0,dx=0,dy=0,raf=0,time=0,active=false;
  const clamp = n=>Math.max(-1,Math.min(1,n));
  // 大厅平移合成层，聊天移动 PIXI 舞台以同步像素检测和触摸区域。
  const hud=document.querySelector(lobby?'#ffView':'#ui footer');
  const header=document.querySelector(lobby?'.ff-head':'#ui header');
  const controls='button, input, textarea, select, summary, a, [role="button"]';
  let ux=0,uy=0,holding=false,pressed=false;
  function paint() {
    const stage=window.__chatApp?.stage;
    const scale=Math.min(1.32,Math.max(innerWidth/1450,innerHeight/970));
    const px=-x*34*scale, py=-y*17*scale;
    if(lobby) canvas.style.translate=x||y ? px+'px '+py+'px' : '';
    else if(stage) stage.position.set(px,py);
    const resting=!ux && !uy;
    if(hud) hud.style.translate=resting?'':(-ux*10*scale)+'px '+(-uy*6*scale)+'px';
    if(header) header.style.translate=resting?'':(-ux*6*scale)+'px '+(-uy*3*scale)+'px';
    for(const {node,travel} of planes){
      node.style.transform='translate3d('+(-x*travel)+'px,'+(-y*travel*.6)+'px,0)';
    }
  }
  function frame(now) {
    const step = 1-Math.exp(-Math.min(50,now-time)/92);
    time=now;
    x+=(dx-x)*step;
    y+=(dy-y)*step;
    // 悬停或按住控件时锁定操作层，离开后平滑跟上，避免突然跳位。
    const locked=active && (holding || pressed);
    if(!locked){
      ux+=(dx-ux)*step;
      uy+=(dy-uy)*step;
    }
    if(Math.abs(dx-x)+Math.abs(dy-y)<.001 && (locked || Math.abs(dx-ux)+Math.abs(dy-uy)<.001)){
      if(!locked){ ux=dx; uy=dy; }
      x=dx; y=dy; raf=0;
    } else raf=requestAnimationFrame(frame);
    paint();
  }
  function aim(a,b) {
    dx=a;dy=b;
    if(!raf && (x!==dx || y!==dy || ux!==dx || uy!==dy)){
      time=performance.now();
      raf=requestAnimationFrame(frame);
    }
  }
  function sync() {
    if(failed) return;
    const custom=bg?.classList.contains('on');
    const on=enabled && !reduced.matches && !custom && (!lobby || body.classList.contains('at-home'));
    button.disabled=reduced.matches || !!custom;
    button.setAttribute('aria-pressed',String(on));
    button.title=custom?'自选背景保留原有位置':reduced.matches?'系统已开启减少动态效果':on?'关闭海景分层视差':'开启海景分层视差';
    if(on) prepare();
    body.classList.toggle('bay-on',on);
    active=on && !document.hidden && !document.querySelector('dialog[open],#setMask.on,#ffDock:popover-open');
    if (!active) holding=pressed=false;
    if (!on || document.hidden){
      cancelAnimationFrame(raf);
      raf=time=x=y=dx=dy=ux=uy=0;
      paint();
    } else if(!active) aim(0,0);
  }
  button.onclick=()=>{
    enabled=!enabled;
    try { localStorage.setItem(key,enabled?'on':'off'); } catch {}
    sync();
  };
  addEventListener('storage',e=>{if(e.key===key){enabled=e.newValue!=='off';sync();}});
  document.addEventListener('pointermove',e=>{
    if(!active || e.pointerType==='touch') return;
    holding=!!e.target.closest?.(controls);
    aim(clamp(2*e.clientX/innerWidth-1),clamp(2*e.clientY/innerHeight-1));
  },{passive:true});
  document.addEventListener('pointerdown',()=>{if(active) pressed=true;},true);
  const release=()=>{pressed=false;if(active && !holding) aim(dx,dy);};
  addEventListener('pointerup',release,true);
  addEventListener('pointercancel',release,true);
  const reset=()=>{ holding=pressed=false; aim(0,0); };
  document.addEventListener('pointerleave',reset);
  addEventListener('blur',reset);
  addEventListener('resize',reset);
  reduced.addEventListener('change',sync);
  document.addEventListener('visibilitychange',sync);
  document.querySelector('#ffDock')?.addEventListener('toggle',sync);
  function observe(){
    const observer=new MutationObserver(sync);
    for(const el of [body,bg,document.querySelector('#setMask'),document.querySelector('.character')]){
      if(el) observer.observe(el,{attributes:true,attributeFilter:['open','class']});
    }
    sync();
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',observe);
  else observe();
})();
