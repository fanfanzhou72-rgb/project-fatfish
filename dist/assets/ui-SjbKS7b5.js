import{e as q,B as x,P as M,t as T,s as A,a as L}from"./main-nss0YHwL.js";import{overlayPlugin as C}from"./overlay-DGg7VGj7.js";const w=(...e)=>console.log("[pf-mobile]",...e),u={pet:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 11c0 5.6-7 10-7 10z"/><circle cx="9.5" cy="10.5" r=".7" fill="currentColor"/><circle cx="14.5" cy="10.5" r=".7" fill="currentColor"/></svg>',chat:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9 9 0 0 1-3.8-.8L3 21l1.9-5.1A8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z"/></svg>',settings:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z"/></svg>',sparkle:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8"/></svg>',send:'<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3.4 20.4l17.4-8.4a.6.6 0 0 0 0-1.1L3.4 2.6a.6.6 0 0 0-.8.8L5.4 11 3 20.1a.6.6 0 0 0 .8.8z"/></svg>'};let i=null,h=null,g=null,y=null;function F(){if(i)return;i=document.createElement("div"),i.id="pf-mobile",i.innerHTML=`
    <div id="pf-pages">
      <section class="pf-page active" id="pf-page-pet"></section>

      <section class="pf-page" id="pf-page-chat">
        <div class="pf-head">
          <div>
            <h2>跟她说话</h2>
            <div class="pf-sub" id="pf-chat-status">还没接后端</div>
          </div>
        </div>
        <div id="pf-msgs"></div>
        <div id="pf-composer">
          <textarea id="pf-input" rows="1" placeholder="说点什么…"></textarea>
          <button id="pf-send" title="发送">${u.send}</button>
        </div>
      </section>

      <section class="pf-page" id="pf-page-settings">
        <div class="pf-head">
          <div>
            <h2>设置</h2>
            <div class="pf-sub">大肥鱼 · 手机版 0.1.0</div>
          </div>
        </div>
        <div id="pf-settings-body"></div>
      </section>

      <div id="pf-sheet">
        <div class="pf-sheet-head">
          <div class="pf-sheet-title">让她动一下</div>
          <button class="pf-sheet-close" data-close>×</button>
        </div>
        <div class="pf-sheet-body" id="pf-sheet-body"></div>
      </div>
    </div>

    <button id="pf-fab" title="让她动一下">${u.sparkle}</button>

    <nav id="pf-nav">
      <button class="pf-tab active" data-tab="pet">${u.pet}<span>她</span></button>
      <button class="pf-tab" data-tab="chat">${u.chat}<span>聊天</span></button>
      <button class="pf-tab" data-tab="settings">${u.settings}<span>设置</span></button>
    </nav>

    <div id="pf-toast"></div>
  `,document.body.appendChild(i),h=i.querySelector("#pf-sheet"),i.querySelector("#pf-fab")?.addEventListener("click",()=>{h?.classList.contains("open")?k():P()}),g=i.querySelector("#pf-toast"),K(),N(),H(),j(),i.classList.add("on"),I(),w("移动端 UI 已挂载")}function I(){let e=0;const t=window.setInterval(()=>{e++;const n=document.getElementById("pet-chat");if(n){n.style.display="none",n.setAttribute("data-pf-hidden","1"),window.clearInterval(t),w("桌面版聊天面板已隐藏");return}e>30&&window.clearInterval(t)},200)}function H(){i&&i.querySelectorAll(".pf-tab").forEach(e=>{e.addEventListener("click",()=>{const t=e.dataset.tab;B(t)})})}function B(e){i&&(i.querySelectorAll(".pf-page").forEach(t=>t.classList.remove("active")),i.querySelector("#pf-page-"+e)?.classList.add("active"),i.querySelectorAll(".pf-tab").forEach(t=>{t.classList.toggle("active",t.dataset.tab===e)}),e!=="pet"&&k(),w("切到",e))}function P(){h?.classList.add("open"),i?.querySelector("#pf-fab")?.classList.add("hide")}function k(){h?.classList.remove("open"),i?.querySelector("#pf-fab")?.classList.remove("hide")}function G(){return!!h?.classList.contains("open")}function K(){const e=i?.querySelector("#pf-sheet-body");if(!e)return;const t=q,n=Object.keys(M),a=x,d=document.createElement("div"),r=document.createElement("div");r.innerHTML='<div class="pf-group-label">情绪</div><div class="pf-grid" data-g="emo"></div>',d.appendChild(r);const l=r.querySelector('[data-g="emo"]');for(const s of t)l.appendChild(b(s,()=>{L(s,1),c("表情："+s)}));l.appendChild(b("正常",()=>{L("无",1),c("表情已清除")}));const f=document.createElement("div");f.innerHTML='<div class="pf-group-label">道具</div><div class="pf-grid" data-g="prop"></div>',d.appendChild(f);const m=f.querySelector('[data-g="prop"]');for(const s of n){const v=b(s,()=>{T(s),v.classList.toggle("on"),c(s+(v.classList.contains("on")?"：开":"：关"))});m.appendChild(v)}const p=document.createElement("div");p.innerHTML='<div class="pf-group-label">体型</div><div class="pf-grid" data-g="body"></div>',d.appendChild(p);const o=p.querySelector('[data-g="body"]');for(const s of a){const v=b(s,()=>{A(s),o.querySelectorAll(".pf-chip").forEach(E=>E.classList.remove("on")),v.classList.add("on"),c("体型："+s)});s==="默认体型"&&v.classList.add("on"),o.appendChild(v)}e.innerHTML="",e.appendChild(d),i?.querySelector("[data-close]")?.addEventListener("click",k)}function b(e,t){const n=document.createElement("button");return n.className="pf-chip",n.textContent=e,n.addEventListener("click",t),n}function N(){const e=i?.querySelector("#pf-settings-body");if(!e)return;e.innerHTML=`
    <div class="pf-card">
      <div class="pf-row">
        <div>
          <div class="pf-row-label">DeepSeek API Key</div>
          <div class="pf-row-desc">聊天用。不填她只能播预置台词</div>
        </div>
      </div>
      <div class="pf-row">
        <input class="pf-input-sm" id="pf-key" placeholder="sk-..." />
        <button class="pf-btn primary" id="pf-key-save">保存</button>
      </div>
    </div>

    <div class="pf-card">
      <div class="pf-row">
        <div>
          <div class="pf-row-label">桌面悬浮</div>
          <div class="pf-row-desc" id="pf-ov-desc">让她浮在桌面和所有 App 之上</div>
        </div>
        <button class="pf-btn" id="pf-ov-toggle">开启</button>
      </div>
    </div>

    <div class="pf-card">
      <div class="pf-row">
        <div>
          <div class="pf-row-label">显示模式</div>
          <div class="pf-row-desc">全屏还是留出状态栏</div>
        </div>
        <button class="pf-btn" id="pf-toggle-immersive">切换</button>
      </div>
      <div class="pf-row">
        <div>
          <div class="pf-row-label">帧率上限</div>
          <div class="pf-row-desc">手机上 30 帧更省电</div>
        </div>
        <button class="pf-btn" id="pf-fps">60</button>
      </div>
    </div>

    <div class="pf-card">
      <div class="pf-row">
        <div>
          <div class="pf-row-label">版本</div>
          <div class="pf-row-desc">Project Fatfish · 手机版 0.1.0</div>
        </div>
      </div>
      <div class="pf-row">
        <div>
          <div class="pf-row-label">设备</div>
          <div class="pf-row-desc" id="pf-device">-</div>
        </div>
      </div>
    </div>

    <div class="pf-hint">
      这一版还在开发中：<br>
      · 聊天后端还没接（要先在服务器上跑起来）<br>
      · 语音、模型切换、记忆管理还没做<br>
      · 摸头/拖拽是纯触摸实现，跟桌面版的鼠标行为略有不同
    </div>
  `;const t=e.querySelector("#pf-ov-toggle"),n=e.querySelector("#pf-ov-desc"),a=async()=>{const o=C();if(!o){t&&(t.textContent="不支持",t.disabled=!0),n&&(n.textContent="当前环境没有悬浮窗能力（浏览器里跑不了）");return}try{const s=await o.state();t&&(t.textContent=s.running?"关闭":"开启"),n&&(n.textContent=s.running?"她正在桌面上悬浮 · 点关闭收回":s.granted?"让她浮在桌面和所有 App 之上":"需要「显示在其他应用上层」权限")}catch(s){w("读悬浮窗状态失败",String(s))}};a(),t?.addEventListener("click",async()=>{const o=C();if(o)try{const s=await o.state();if(s.running)await o.stop(),c("悬浮窗已关闭");else{if(!s.granted){c("请在弹出的设置页里允许「显示在其他应用上层」"),await o.requestPermission(),window.setTimeout(()=>{a()},1200);return}await o.start(),c("她到桌面上了")}window.setTimeout(()=>{a()},800)}catch(s){c("操作失败："+String(s&&s.message||s).slice(0,40))}}),document.addEventListener("visibilitychange",()=>{document.hidden||window.setTimeout(()=>{a()},400)});const d=e.querySelector("#pf-device");if(d){const s=navigator.userAgent.match(/Android[\s\d.]*/);d.textContent=(s?s[0]:"未知")+" · "+window.screen.width+"×"+window.screen.height}const r=e.querySelector("#pf-key"),l=localStorage.getItem("pf.apiKey")||"";r&&(r.value=l),e.querySelector("#pf-key-save")?.addEventListener("click",()=>{const o=(r?.value||"").trim();o?(localStorage.setItem("pf.apiKey",o),c("Key 已保存")):(localStorage.removeItem("pf.apiKey"),c("Key 已清除"))});const f=e.querySelector("#pf-fps"),m=[60,30,15];let p=0;f?.addEventListener("click",()=>{p=(p+1)%m.length;const o=m[p];f.textContent=String(o);try{window.__pet?.setMaxFps?.(o)}catch{}c("帧率上限 "+o)}),e.querySelector("#pf-toggle-immersive")?.addEventListener("click",()=>{const o=document.documentElement;o.classList.toggle("pf-immersive"),c(o.classList.contains("pf-immersive")?"沉浸模式":"普通模式")})}function j(){const e=i?.querySelector("#pf-input"),t=i?.querySelector("#pf-send"),n=i?.querySelector("#pf-msgs");if(!e||!t||!n)return;S("sys","这一版还没接后端，说话不会有回应。");const a=async()=>{const d=e.value.trim();if(!d)return;e.value="",e.style.height="auto",S("me",d);const r=O(),l=await D();if(r.remove(),S("her",l.content),l.emotion)try{L(l.emotion,1)}catch{}};t.addEventListener("click",a),e.addEventListener("keydown",d=>{d.key==="Enter"&&!d.shiftKey&&(d.preventDefault(),a())}),e.addEventListener("input",()=>{e.style.height="auto",e.style.height=Math.min(120,e.scrollHeight)+"px"})}function S(e,t){const n=i?.querySelector("#pf-msgs");if(!n)return null;const a=document.createElement("div");return a.className="pf-msg "+e,a.textContent=t,n.appendChild(a),n.scrollTop=n.scrollHeight,a}function O(){const e=i?.querySelector("#pf-msgs"),t=document.createElement("div");return t.className="pf-typing",t.innerHTML="<i></i><i></i><i></i>",e?.appendChild(t),e&&(e.scrollTop=e.scrollHeight),t}async function D(e){return await new Promise(n=>setTimeout(n,700)),localStorage.getItem("pf.apiKey")?{content:"（后端还没接。等我接上服务器上的 Agent，就能真的回你了）"}:{content:"（还没填 API Key，去设置页填一个我才能真的回答你）"}}function c(e,t=1800){g&&(g.textContent=e,g.classList.add("show"),y!=null&&window.clearTimeout(y),y=window.setTimeout(()=>{g?.classList.remove("show"),y=null},t))}export{k as closeSheet,F as initMobileUI,G as isSheetOpen,P as openSheet,B as switchTab,c as toast};
