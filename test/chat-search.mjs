import test from "node:test";
import assert from "node:assert/strict";
import {searchIntent,searchChat} from "../electron/chat-search.mjs";

test("群昵称不参与搜索，正常聊天和本机操作保留",()=>{
  for (const s of ["小白：发张小猫的图片","小白：帮我找一张小猫照片","小白：/图 小猫","小白：给我一张小猫的图","小白：发个小猫图片"]) {
    assert.deepEqual(searchIntent(s,true),{image:true,query:"小猫"});
  }
  for (const s of ["今天开心吗","查一下C盘剩余空间","给我发张表情包","看看我的照片","搜索一下我的聊天记录","查看一下内存","搜狗输入法很好用"]) assert.equal(searchIntent(s),null);
  assert.equal(searchIntent("搜一下密码123456").query,"");
  assert.deepEqual(searchIntent("帮我联网搜索一下蓝鲸"),{image:false,query:"蓝鲸"});
});
test("网页提取并过滤无效来源",async t=>{
  t.mock.method(globalThis,"fetch",async url=>{
    assert.equal(new URL(url).searchParams.get("q"),"蓝鲸");
    return new Response("<item><title>无效</title><link>file:///test</link></item><item><title>蓝鲸</title><link>https://example.org/</link><description>海洋&amp;生物</description></item>");
  });
  const r=await searchChat(searchIntent("/搜 蓝鲸"));
  assert.equal(r.sources.length,1);
  assert.equal(r.sources[0].desc,"海洋&生物");
});
test("图片仅从固定服务取回，不访问结果中的任意地址",async t=>{
  const calls=[];
  t.mock.method(globalThis,"fetch",async url=>{
    calls.push(url);
    if(calls.length===1) return new Response(' m="{&quot;t&quot;:&quot;蓝鲸&quot;,&quot;turl&quot;:&quot;https://example.org/?id=OIP.abcdefghijk&quot;,&quot;purl&quot;:&quot;https://example.org/&quot;}"');
    return new Response(Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(900),Buffer.from([255,217])]));
  });
  const r=await searchChat(searchIntent("/图 蓝鲸"));
  assert.equal(calls.length,2);
  assert.ok(calls.every(u=>new URL(u).hostname==="cn.bing.com"));
  assert.ok(r.images[0].dataUrl.startsWith("data:image/jpeg;base64,"));
});
test("断网和取消分别处理",async t=>{
  t.mock.method(globalThis,"fetch",async ()=>{throw Error("模拟离线")});
  const query=searchIntent("搜一下鲸鱼");
  assert.match((await searchChat(query)).text,/没连上/);
  const c=new AbortController();
  c.abort();
  await assert.rejects(searchChat(query,c.signal),{name:"AbortError"});
});
test("找点、搜一些与几张不混入主题，保留点心",()=>{
  for (const verb of ["找点","搜一些","来几张","找一点","发几张","找些"]) {
    assert.equal(searchIntent("昵称：帮我"+verb+"《示例之城》的小青的美图",true).query,"示例之城小青");
  }
  assert.equal(searchIntent("找点心的图片").query,"点心");
});
function sample(title,id) {
  const item={t:title,turl:"https://example.org/?id=OIP."+id,purl:"https://example.org/"+id};
  return ' m="'+JSON.stringify(item).replaceAll('"',"&quot;")+'"';
}
test("空页重试，跳过字典与其他角色，同图不同地址也不重复发",async t=>{
  const html=sample("点的拼音","dictionary")+sample("示例之城女侦探","otherrole")+
    sample("示例之城角色扉页 小青","character1")+sample("示例之城小青","character2")+sample("示例之城小青新图","character3");
  let n=0;
  t.mock.method(globalThis,"fetch",async url=>{
    if(url.includes("/images/"))return new Response(n++===0?"<html></html>":html);
    assert.match(url,/character/);
    return new Response(Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(700,url.includes("character3")?3:1),Buffer.from([255,217])]));
  });
  const x=searchIntent("帮我找点示例之城小青的美图");
  const a=await searchChat(x),b=await searchChat(x);
  assert.match(a.text,/character1/);
  assert.match(b.text,/character3/);
  assert.notEqual(a.images[0].dataUrl,b.images[0].dataUrl);
});
test("同名商品不冒充角色美图",async t=>{
  t.mock.method(globalThis,"fetch",async ()=>new Response(sample("小青旗舰店","shopping1")));
  const result=await searchChat(searchIntent("帮我找点小青的美图"));
  assert.equal(result.images,undefined);
  assert.match(result.text,/作品名/);
});
