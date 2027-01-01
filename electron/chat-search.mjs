import { createHash } from "node:crypto";

// 聊天检索只接收本条消息提取的关键词，不读取记忆、当前窗口或对话历史。
export function searchIntent(raw, plugin = false) {
  let text = String(raw || "").trim();
  if (plugin) text = text.replace(/^[^：\n]{1,60}：(?=(?:请|帮|给|搜|查|找|发|来|看|联|上|网|能|我|\/))/u, "");
  if (/[\r\n]/.test(text)) return null;
  text = text.replace(/^(?:能不能|可以|能否)?(?:请你|请|麻烦你|麻烦)?(?:帮我|给我(?!(?:一|1)?张)|替我)?\s*/, "");
  const photo = /^(?:\/图(?:\s+|$)|搜图|找图|发图|(?:搜|找|发|来|看|给我)(?:一下|给我)?(?:一|1|几)?张)(.*)$/u.exec(text);
  const web = /^(?:\/搜(?:\s+|$)|(?:上网|联网|网上|在网上|去网上)?(?:搜索一下|搜索|搜一下|查一下|查一查|搜一搜|查查|搜搜|搜(?!(?:狗|狐|救|索引))|查(?=\s))|联网看看)(.*)$/u.exec(text);
  const suffix = /(?:图片|照片|相片|壁纸|的图|美图)(?:给我|看看|吧|吗|呀|啊)?[？?！!。]*$/;
  const casual = suffix.test(text) && /^(?:我想看|看看|找一下|发给我|来个|发个|找个|来|找|发)(.*)$/.exec(text);
  const match = photo || web || casual;
  if (!match) return null;
  const image = !!(photo || casual || suffix.test(text));
  if (image && /(?:表情包|自拍|截图)/.test(text)) return null;
  let q = match[1].replace(/^[\s:：]+/,"").replace(/[？?！!。]+$/,"").trim();
  if (image) {
    q = q.replace(suffix,"").replace(/的$/,"").trim();
    if (/^(?:找|发|来|搜|给我|我想看|看看)(?:一点|一些|几张|几幅|些|点(?!心|缀|赞|阵|燃|滴))/.test(text)) {
      q = q.replace(/^(?:一点|一些|几张|几幅|些|点)\s*/,"");
    }
    q = q.replace(/^《([^》]+)》\s*(?:里的|中的|的)?/,"$1").trim();
  }
  // 本机指令仍由原对话链路处理，带明显凭据的查询不提交给搜索服务。
  if (/^(?:[a-z]盘|本机|任务管理器|进程|本地|剪贴板|桌面|电脑|文件|内存|我的|主人|聊天记录|最近的对话|硬盘|屏幕|截图|系统设置|记忆|磁盘|[a-z]:|[\\/])/i.test(q)) return null;
  if (image && /^(?:图|表情包|自拍|截图|你自己|我自己|我|你)$/.test(q)) return null;
  if (/(?:密码|密钥|验证码|身份证|api[_ -]?key|sk-[\w-]{10}|https?:\/\/|[\w.+-]+@[\w.-]+|\d{11,})/i.test(q)) return {image,query:""};
  if (!q || q.length > 100) return {image,query:""};
  return image && /美图|壁纸|立绘|插画|原画/.test(text) ? {image,query:q,art:true} : {image,query:q};
}

const decode = s => s.replace(/&(?:amp|quot|lt|gt|apos|nbsp|#\d+|#x[\da-f]+);/gi, x => {
  const n=x[1]==="#" ? parseInt(x.slice(x[2]==="x"?3:2),x[2]==="x"?16:10) : 0;
  return n>0 && n<=0x10ffff ? String.fromCodePoint(n) : ({"&amp;":"&","&quot;":'"',"&apos;":"'","&lt;":"<","&gt;":">","&nbsp;":" "}[x]||" ");
});
const clean = s => s.replace(/<[^>]*>|\[IMG:|[\u0000-\u001f]/gi," ").replace(/\s+/g," ").trim();
function link(value) {
  try {
    const u = new URL(value);
    if (/^https?:$/.test(u.protocol) && !u.username && !u.password && u.href.length<=240 && !u.href.includes("[IMG:")) return u.href;
  } catch {}
  return "";
}
async function read(url, signal, max) {
  const r=await fetch(url,{signal,redirect:"error",headers:{"Accept-Language":"zh-CN,zh;q=0.9"}});
  if (!r.ok || Number(r.headers.get("content-length"))>max) {await r.body?.cancel();throw Error("响应不可用")}
  const chunks=[];let total=0;
  for await (const chunk of r.body) {
    total+=chunk.length;
    if(total>max) throw Error("内容过大");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
// 标题须覆盖完整主题，允许作品名与人物名之间插入“角色扉页”等说明。
const compact = s => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu,"");
const recentPhotos = new Set();
function rankPhotos(html, query, art) {
  const key = compact(query);
  if (!key) return [];
  const rows = [];
  for (const m of html.matchAll(/\sm="(\{[^"]+\})"/g)) {
    try {
      const item = JSON.parse(decode(m[1]));
      const url = link(item.purl), thumb = new URL(item.turl);
      const id = thumb.searchParams.get("id");
      if (!url || thumb.hostname.includes("explicit") || !/^OIP\.[A-Za-z0-9_-]{8,100}$/.test(id)) continue;
      const title = clean(String(item.t || "")).slice(0,180);
      const subject = compact(title);
      let score = subject.includes(key) ? 10 : 0;
      if (!score) {
        for (let i=2; i<=key.length-2; i++) {
          if (subject.includes(key.slice(0,i)) && subject.includes(key.slice(i))) { score=8; break; }
        }
      }
      if (!score) continue;
      if (art && /旗舰店|京东|天猫|淘宝|购买|品牌|精油|护肤|精华油|化妆品|自营|批发|优惠|价格|多少钱/.test(title)) continue;
      if (/角色扉页|立绘|插画|原画|同人|壁纸|高清美图|写真/.test(title)) score+=6;
      if (/技能|攻略|下载|价格|教程|是谁|介绍|字典|拼音|部首/.test(title)) score-=3;
      rows.push({id,url,title:title.slice(0,65),score});
    } catch {}
  }
  return rows.sort((a,b)=>b.score-a.score);
}
export async function searchChat({query,image,art=false}, cancel=new AbortController().signal) {
  const signal=AbortSignal.any([cancel,AbortSignal.timeout(15000)]);
  const empty={text:"没找到合适的"+(image?"图片":"网页")+"，换个关键词试试吧。"};
  if (!query) return {text:"告诉我一个简短的关键词吧，比如“搜一下蓝鲸”或“发张蓝鲸的照片”。"};
  const base="https://cn.bing.com/"+(image?"images/search?adlt=strict&":"search?format=rss&")+"q="+encodeURIComponent(query);
  try {
    signal.throwIfAborted();
    const html=(await read(base,signal,2500000)).toString();
    if (!image) {
      const rows=[];
      for(const match of html.matchAll(/<item>([\s\S]*?)<\/item>/gi)){
        const field=k=>clean(decode(match[1].match(new RegExp("<"+k+">([\\s\\S]*?)</"+k+">","i"))?.[1]||""));
        const url=link(field("link")),title=field("title");
        if(!url||!title||rows.some(x=>x.url===url))continue;
        const desc=field("description");
        rows.push({url,title:title.slice(0,50),desc:desc.slice(0,105)+(desc.length>105?"…":"")});
        if(rows.length===2)break;
      }
      if(!rows.length)return empty;
      return {text:"我搜到了这些网页（必应摘要）\n"+rows.map((x,i)=>(i+1)+". "+x.title+"　"+x.desc+"\n"+x.url).join("\n"),sources:rows};
    }
    let ranked=rankPhotos(html,query,art);
    // 同一查询偶尔返回只有页面框架或广告的版本。最多补查一次，共用原超时。
    if (!ranked.length && !signal.aborted) {
      try {
        const retry = await read(base+"&first=1",signal,2500000);
        ranked=rankPhotos(retry.toString(),query,art);
      } catch { signal.throwIfAborted(); }
    }
    signal.throwIfAborted();
    if (!ranked.length && art) return {text:"没找到能确认是这个主题的美图。能告诉我作品名和角色全名，或者换个更具体的关键词吗？"};
    const seenIds=new Set();
    let duplicate=false;
    for(const {id,url,title} of ranked){
      signal.throwIfAborted();
      if(seenIds.has(id)) continue;
      if(seenIds.size>=8) break;
      seenIds.add(id);
      try {
        // 仅向固定的缩略图服务请求标识，不访问搜索结果中的任意地址。
        const b=await read("https://cn.bing.com/th?id="+id+"&pid=15.1",AbortSignal.any([signal,AbortSignal.timeout(3400)]),650000);
        if(b.length<500 || b[0]!==255 || b[1]!==216 || b[2]!==255 || b.at(-2)!==255 || b.at(-1)!==217)continue;
        const digest=createHash("sha256").update(b).digest("hex");
        if(recentPhotos.has(digest)){ duplicate=true; continue; }
        recentPhotos.add(digest);
        if(recentPhotos.size>12) recentPhotos.delete(recentPhotos.values().next().value);
        return {text:"给你找到这张啦～ "+title+"\n"+url,sources:[{title,url}],images:[{name:"bing.jpg",dataUrl:"data:image/jpeg;base64,"+b.toString("base64")}]};
      }catch{}
    }
    signal.throwIfAborted();
    return duplicate ? {text:"这次只找到了刚发过的图片，换个关键词试试吧。"} : empty;
  }catch(e){
    cancel.throwIfAborted();
    return {text:signal.aborted?"联网超时了，过会儿再试试吧。":"这次没连上搜索服务，稍后再试吧。"};
  }
}
