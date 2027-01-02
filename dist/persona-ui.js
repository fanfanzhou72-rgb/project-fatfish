// 两个窗口共用一个编辑器，预览只运行本地心理规则。
(() => {
  const api = window.petChatScene;
  const modal = document.createElement('dialog');
  modal.className = 'character';
  modal.setAttribute('aria-labelledby', 'persona-title');
  modal.innerHTML = `
    <div class="character-head"><img src="./avatar-ai.png" alt="">
      <div><h2 id="persona-title">调整人格</h2><small>桌面聊天和 QQ 共用 · 保存后下一条消息生效</small></div>
      <button id="dismiss" aria-label="关闭">×</button>
    </div>
    <div class="studio">
      <div class="writing">
        <label for="card">人格设定</label>
        <div id="locked"><b></b><button id="unlock">更改标题</button></div>
        <div class="chips" id="styles"><span>添加偏好</span><button>日常更鲜明</button><button>更简短</button><button>更健谈</button></div>
        <textarea id="card" spellcheck="false" placeholder="写下她怎么称呼你、平时的语气，再给一两句对话示例。"></textarea>
        <small id="help"></small>
      </div>
      <div class="try">
        <label for="sample">试一句</label>
        <input id="sample" value="在干嘛" maxlength="300">
        <div class="chips"><button>我回来了</button><button>我再养一只桌宠</button><button>在干嘛</button></div>
        <div class="preview"><small>触发的心理状态</small><strong></strong><p></p></div>
        <small>只检查单句规则，不生成回复，不发送消息。实际聊天还会参考上下文。</small>
      </div>
    </div>
    <div class="bottom"><span id="feedback" role="status"></span><button id="reset">撤销修改</button><button class="bright" id="apply">保存人格</button></div>`;
  document.body.append(modal);
  const q = s => modal.querySelector(s);
  const area = q('#card'), sample = q('#sample'), status = q('#feedback');
  let saved = '', prefix = '', revision = 0, pending = false;
  const title = s => s.trim().match(/^【([^】\n]+)】/)?.[1];
  function paint(text) {
    const name = text == null ? '读取失败' : title(text) || (text.trim() ? '自定义人格' : '默认人格');
    document.querySelectorAll('[data-persona-name]').forEach(el => {
      el.textContent = name;
      el.title = name;
    });
  }
  let current;
  window.refreshPersonaLabels = () => paint(current);
  async function refresh() {
    const r = await api.personaGet().catch(() => null);
    current = r?.ok ? r.text : null;
    paint(current);
  }
  const draft = () => (prefix + area.value).trim();
  const dirty = () => draft().replace(/\r\n/g,'\n') !== saved.trim().replace(/\r\n/g,'\n');
  async function preview() {
    const ticket = ++revision;
    const state = q('.preview strong'), hint = q('.preview p');
    q('#reset').disabled = !dirty() || pending;
    q('#apply').disabled = pending;
    status.textContent = dirty() ? '尚未保存' : '';
    const line = sample.value.trim();
    const result = line ? await api.personaPreview(draft(), line).catch(() => null) : '';
    if (ticket !== revision) return;
    const tag = result?.match(/^【([^】]+)】/);
    state.textContent = !line ? '等待输入' : result == null ? '预览不可用' : tag?.[1] || '通用心理';
    hint.textContent = result?.slice(tag?.[0].length || 0) || '';
  }
  function populate(text, unlock = false) {
    prefix = !unlock && text.match(/^【[^】\n]+】[ \t]*\r?\n/)?.[0] || '';
    q('#locked').hidden = !prefix;
    q('#locked b').textContent = title(text) || '';
    area.value = text.slice(prefix.length);
    q('#help').textContent = prefix ? '直接修改正文即可。标题已保护，避免误关配套心理规则。' : '修改首行标题可能切换心理规则。清空后保存可恢复默认人格。';
    preview();
  }
  async function open() {
    await refresh();
    if (current == null) return window.alert('无法读取人格，未覆盖原有设置。');
    saved = current;
    sample.value = '在干嘛';
    populate(saved);
    modal.showModal();
    area.focus();
    area.setSelectionRange(0,0);
    area.scrollTop=0;
  }
  const styles = {
    '日常更鲜明': '即使只是普通问候，也让人从选词和小细节听出我的性格。不等对方提起人设，不照抄示例。',
    '更简短': '闲聊尽量一两句，先直接接话，不重复解释。',
    '更健谈': '闲聊时多展开一个具体细节，顺着对方的话延续话题。'
  };
  q('#styles').onclick = e => {
    const option = e.target.textContent;
    if (pending || !Object.hasOwn(styles, option)) return;
    const extra = '【日常说话偏好】' + styles[option];
    const lines = area.value.split('\n').filter(line =>
      !Object.entries(styles).some(([key, value]) =>
        (key === option || (key !== '日常更鲜明' && option !== '日常更鲜明')) &&
        line === '【日常说话偏好】' + value));
    area.value = [...lines, extra].join('\n').trim();
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
    area.scrollTop = area.scrollHeight;
    preview();
  };
  q('#unlock').onclick = () => { populate(draft(),true); area.focus(); };
  q('#reset').onclick = () => populate(saved);
  q('.try .chips').onclick = e => {
    if (e.target.tagName === 'BUTTON') { sample.value = e.target.textContent; preview(); }
  };
  area.oninput = sample.oninput = preview;
  q('#apply').onclick = async () => {
    if (pending) return;
    if (!draft() && saved && !confirm('清空当前人格并恢复默认设置？')) return;
    pending = true;
    area.disabled = q('#unlock').disabled = q('#reset').disabled = q('#apply').disabled = true;
    const r = await api.personaSet(draft(), saved).catch(() => null);
    pending = false;
    area.disabled = q('#unlock').disabled = q('#apply').disabled = false;
    if (!r?.ok) { status.textContent = r?.error || '保存失败，请重试'; q('#reset').disabled=false; return; }
    current = saved = r.text;
    paint(current);
    populate(saved);
    status.textContent = '已保存 · 下条消息生效';
  };
  function close() {
    if (!pending && (!dirty() || confirm('放弃尚未保存的人格修改？'))) modal.close();
  }
  q('#dismiss').onclick = close;
  modal.oncancel = e => { e.preventDefault(); close(); };
  modal.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.ctrlKey && e.key === 'Enter') { e.preventDefault(); q('#apply').click(); }
  });
  document.addEventListener('click', e => { if(e.target.closest('[data-persona]')) open(); });
  window.addEventListener('focus',refresh);
  refresh();
})();