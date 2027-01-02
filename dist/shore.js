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