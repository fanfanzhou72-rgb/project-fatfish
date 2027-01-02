// 大厅只保留一个 Live2D 实例，控制台刷新不重复创建纹理。
(() => {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const body = document.body;
  const canvas = document.querySelector('#lobbyStage');
  let app, pet, loading, attempted, activeURL;
  let tx=0, ty=0;
  function animate(target,options) {
    if (!window.anime || reduced.matches || document.hidden) return;
    anime.animate(target,{ease:'out(4)',duration:520,...options});
  }
  function layout() {
    if (!pet) return;
    const w = canvas.parentElement.clientWidth, h = canvas.parentElement.clientHeight;
    if (!w || !h) return;
    app.renderer.resize(w,h);
    pet.scale.set(1);
    const mw=pet.width||1, mh=pet.height||1;
    const scale=Math.min(h*1.53/mh,w*1.6/mw);
    pet.scale.set(scale);
    pet.x=(w-mw*scale)/2;
    pet.y=h*.114-(mh*scale*.10);
  }
  function visibility() {
    if(!app) return;
    if(document.hidden || !body.classList.contains('at-home') || document.querySelector('dialog[open]')){
      app.stop();

    } else {
      layout();

      app.start();
    }
  }
  async function load(url) {
    if (!canvas || loading || !url || attempted === url) return;
    attempted=url;
    loading=true;
    try {
      if (!app) {
        app=new PIXI.Application({view:canvas,backgroundAlpha:0,autoDensity:true,resolution:Math.min(2,devicePixelRatio),powerPreference:'low-power',premultipliedAlpha:false});
        app.ticker.maxFPS=30;
      }
      const next=await PIXI.live2d.Live2DModel.from(url,{autoUpdate:false,autoInteract:false});
      if (pet) {app.stage.removeChild(pet);pet.destroy({children:true,texture:true,baseTexture:true});}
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
        x+=(tx-x)*.14;
        y+=(ty-y)*.14;
        core.setParameterValueById('ParamAngleX',x*22);
        core.setParameterValueById('ParamAngleY',-y*18);
        core.setParameterValueById('ParamEyeBallX',-x*.74);
        core.setParameterValueById('ParamEyeBallY',-y*.72);
      });
      app.stage.addChild(pet);
      if(!activeURL) app.ticker.add(()=>pet?.update(Math.min(66,app.ticker.deltaMS)));
      activeURL=url;
      visibility();
      canvas.parentElement.classList.add('ready');
      animate(canvas,{opacity:[0,1],translateY:[20,0],duration:650});
    } catch (e) {
      canvas.parentElement.classList.remove('ready');
      app?.stop();
      console.warn('大厅模型预览不可用',e.message);
    } finally { loading=false; }
  }
  if(canvas){
    addEventListener('resize',layout);
    document.addEventListener('visibilitychange',visibility);
    document.addEventListener('pointermove',e=>{
      if (!pet || !body.classList.contains('at-home') || reduced.matches) return;
      const box=canvas.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const clamp=v=>Math.max(-1,Math.min(1,v));
      tx=clamp((e.clientX-box.left)/box.width*2-1);
      ty=clamp(((e.clientY-box.top)/box.height-.29)*2);
    });
    document.addEventListener('pointerleave',()=>{tx=ty=0;});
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
    if (b && !b.contains(e.relatedTarget)) animate(b,{translateY:[0,-4,0],duration:390});
  });
})();

// 静态海景作为立体卡片的背板。前景、边框和反光分别位于不同深度。
// 只在指针移动与回正时请求帧，不接管角色、聊天或按钮的命中区域。
(() => {
  const body = document.body;
  const lobby = body.classList.contains('console');
  if (!lobby && !body.classList.contains('scene')) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const key = 'fatfish.bayTilt';
  let enabled = true;
  try { enabled = localStorage.getItem(key) !== 'off'; } catch {}
  const viewport = document.createElement('div');
  viewport.className = 'bay-viewport';
  viewport.setAttribute('aria-hidden','true');
  viewport.innerHTML = '<div class="bay-card"><div class="bay-art"></div><div class="bay-rim"></div><div class="bay-shine"></div><div class="bay-dust"></div></div>';
  body.prepend(viewport);
  const card = viewport.firstElementChild;
  const glow = card.querySelector('.bay-shine');
  const button = document.createElement('button');
  button.className = 'bay-toggle hbtn';
  button.setAttribute('aria-label','海景 3D 卡片');
  button.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 2 22 7.5V17L12 22 2 17V7.5ZM2 7.5 12 13 22 7.5M12 13V22"/></svg>3D';
  if (lobby) document.querySelector('.ff-clock').before(button);
  else document.querySelector('#setBtn').before(button);
  const bg = document.getElementById('bg');
  let x=0,y=0,dx=0,dy=0,raf=0,time=0,active=false;
  const clamp = n=>Math.max(-1,Math.min(1,n));
  function paint() {
    card.style.transform = 'rotateX('+(-y*4.1)+'deg) rotateY('+(x*5.3)+'deg)';
    glow.style.transform = 'translate3d('+(-x*39)+'%,'+(-y*28)+'%,9px)';
    glow.style.opacity = String(Math.min(.68,Math.hypot(x,y)*.58));
  }
  function frame(now) {
    const step = 1-Math.exp(-Math.min(50,now-time)/92);
    time=now;
    x+=(dx-x)*step;
    y+=(dy-y)*step;
    if(Math.abs(dx-x)+Math.abs(dy-y)<.001){
      x=dx; y=dy; raf=0;
    } else raf=requestAnimationFrame(frame);
    paint();
  }
  function aim(a,b) {
    dx=a;dy=b;
    if(!raf && (x!==dx || y!==dy)){
      time=performance.now();
      raf=requestAnimationFrame(frame);
    }
  }
  function sync() {
    const custom=bg?.classList.contains('on');
    const on=enabled && !reduced.matches && !custom && (!lobby || body.classList.contains('at-home'));
    button.disabled=reduced.matches || !!custom;
    button.setAttribute('aria-pressed',String(on));
    button.title=custom?'自选背景保留原有位置':reduced.matches?'系统已开启减少动态效果':on?'关闭海景 3D 卡片':'开启海景 3D 卡片';
    body.classList.toggle('bay-on',on);
    active=on && !document.hidden && !document.querySelector('dialog[open],#setMask.on,#ffDock:popover-open');
    if (!on || document.hidden){
      cancelAnimationFrame(raf);
      raf=time=x=y=dx=dy=0;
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
    if(active && e.pointerType!=='touch') aim(clamp(2*e.clientX/innerWidth-1),clamp(2*e.clientY/innerHeight-1));
  },{passive:true});
  const reset=()=>aim(0,0);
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
